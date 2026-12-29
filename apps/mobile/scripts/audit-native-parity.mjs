import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { nativeParityGates, nativeParitySections } from './native-parity-ledger.mjs';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const mobileRoot = path.join(repositoryRoot, 'apps/mobile');
const prohibitedModules = [
  '@capacitor/',
  'next',
  'next/',
  'react-dom',
  'react-dom/',
  'react-native-webview',
];
const prohibitedGlobals = new Set(['document', 'localStorage', 'sessionStorage', 'window']);
const excludedArtifactDirectories = new Set(['.expo', 'android', 'dist', 'ios', 'node_modules']);

function discoverFiles(root, predicate) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && !excludedArtifactDirectories.has(entry.name)) {
        files.push(...discoverFiles(absolute, predicate));
      }
    } else if (predicate(absolute)) {
      files.push(absolute);
    }
  }
  return files.sort();
}

function repositoryPath(absolute, activeRepositoryRoot) {
  return path.relative(activeRepositoryRoot, absolute).split(path.sep).join('/');
}

function productionRoutes(activeMobileRoot, activeRepositoryRoot) {
  return discoverFiles(path.join(activeMobileRoot, 'app'), (file) => /\.[jt]sx?$/.test(file)).map(
    (file) => repositoryPath(file, activeRepositoryRoot),
  );
}

const productionExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

function resolveProductionModule(importer, moduleName, productionFileSet) {
  if (!moduleName.startsWith('.')) return null;
  const base = path.resolve(path.dirname(importer), moduleName);
  const candidates = path.extname(base)
    ? [base]
    : [
        ...productionExtensions.map((extension) => `${base}${extension}`),
        ...productionExtensions.map((extension) => path.join(base, `index${extension}`)),
      ];
  return candidates.find((candidate) => productionFileSet.has(candidate)) ?? null;
}

function productionModuleDependencies(filePath, productionFileSet) {
  const file = sourceFile(filePath);
  const dependencies = new Set();
  const addDependency = (moduleName) => {
    const resolved = resolveProductionModule(filePath, moduleName, productionFileSet);
    if (resolved !== null) dependencies.add(resolved);
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      addDependency(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      const argument =
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? stringModuleArgument(node)
          : null;
      if (argument !== null) addDependency(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return dependencies;
}

function findOrphanProductionModules(activeMobileRoot, activeRepositoryRoot) {
  const productionFiles = [path.join(activeMobileRoot, 'app'), path.join(activeMobileRoot, 'src')]
    .flatMap((root) =>
      discoverFiles(root, (file) => productionExtensions.includes(path.extname(file))),
    )
    .map((file) => path.resolve(file));
  const productionFileSet = new Set(productionFiles);
  const dependencyGraph = new Map(
    productionFiles.map((file) => [file, productionModuleDependencies(file, productionFileSet)]),
  );
  const pending = productionFiles.filter((file) =>
    file.startsWith(`${path.join(activeMobileRoot, 'app')}${path.sep}`),
  );
  const reachable = new Set(pending);
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    for (const dependency of dependencyGraph.get(current) ?? []) {
      if (reachable.has(dependency)) continue;
      reachable.add(dependency);
      pending.push(dependency);
    }
  }
  const sourceRoot = `${path.join(activeMobileRoot, 'src')}${path.sep}`;
  const testSupportRoot = `${path.join(activeMobileRoot, 'src/test')}${path.sep}`;
  return productionFiles
    .filter(
      (file) =>
        file.startsWith(sourceRoot) &&
        !file.startsWith(testSupportRoot) &&
        !reachable.has(file) &&
        !/\.type-test\.[cm]?[jt]sx?$/.test(file),
    )
    .map((file) => repositoryPath(file, activeRepositoryRoot))
    .sort();
}

function sourceFile(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const extension = path.extname(filePath);
  const scriptKind =
    extension === '.tsx'
      ? ts.ScriptKind.TSX
      : extension === '.jsx'
        ? ts.ScriptKind.JSX
        : ['.js', '.mjs', '.cjs'].includes(extension)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
}

function lineFor(file, node) {
  return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function jsxName(tagName) {
  return ts.isIdentifier(tagName) ? tagName.text : tagName.getText();
}

function jsxAttribute(node, name) {
  return node.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

function attributeExpression(attribute) {
  if (!ts.isJsxAttribute(attribute)) return null;
  const initializer = attribute.initializer;
  if (initializer === undefined || !ts.isJsxExpression(initializer)) return null;
  return initializer.expression ?? null;
}

function isNoopFunction(node) {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  if (ts.isBlock(node.body)) return node.body.statements.length === 0;
  return isNoopExpression(node.body);
}

function isNoopExpression(node) {
  if (isNoopFunction(node)) return true;
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    return true;
  }
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  if (
    ts.isVoidExpression(node) &&
    ((ts.isNumericLiteral(node.expression) && node.expression.text === '0') ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'undefined'))
  ) {
    return true;
  }
  if (ts.isConditionalExpression(node)) {
    return isNoopExpression(node.whenTrue) && isNoopExpression(node.whenFalse);
  }
  return false;
}

function emptyFunctionBindings(file) {
  const bindings = new Set();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isNoopFunction(node.initializer)
    ) {
      bindings.add(node.name.text);
    }
    if (
      ts.isFunctionDeclaration(node) &&
      node.name !== undefined &&
      node.body?.statements.length === 0
    ) {
      bindings.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return bindings;
}

function isPropertyNameIdentifier(node) {
  return (
    (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
    (ts.isPropertyAssignment(node.parent) && node.parent.name === node) ||
    (ts.isPropertySignature(node.parent) && node.parent.name === node) ||
    (ts.isPropertyDeclaration(node.parent) && node.parent.name === node) ||
    (ts.isMethodDeclaration(node.parent) && node.parent.name === node)
  );
}

function bindingNameContains(name, target) {
  if (ts.isIdentifier(name)) return name.text === target;
  return name.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindingNameContains(element.name, target),
  );
}

function statementDeclaresName(statement, name) {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some((declaration) =>
      bindingNameContains(declaration.name, name),
    );
  }
  return (
    ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === name) ||
    (ts.isImportDeclaration(statement) &&
      (statement.importClause?.name?.text === name ||
        (statement.importClause?.namedBindings !== undefined &&
          ((ts.isNamedImports(statement.importClause.namedBindings) &&
            statement.importClause.namedBindings.elements.some((element) =>
              bindingNameContains(element.name, name),
            )) ||
            (ts.isNamespaceImport(statement.importClause.namedBindings) &&
              statement.importClause.namedBindings.name.text === name)))))
  );
}

function functionHasVarBinding(functionNode, name) {
  let found = false;
  const visit = (node) => {
    if (found || (node !== functionNode.body && ts.isFunctionLike(node))) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.BlockScoped) === 0 &&
      bindingNameContains(node.name, name)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (functionNode.body !== undefined) visit(functionNode.body);
  return found;
}

function loopDeclaresName(node, name) {
  const initializer =
    ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
      ? node.initializer
      : undefined;
  return (
    initializer !== undefined &&
    ts.isVariableDeclarationList(initializer) &&
    initializer.declarations.some((declaration) => bindingNameContains(declaration.name, name))
  );
}

function hasLexicalBinding(node, name) {
  let current = node.parent;
  while (current !== undefined) {
    if (ts.isFunctionLike(current)) {
      if (
        current.parameters.some((parameter) => bindingNameContains(parameter.name, name)) ||
        ((ts.isFunctionExpression(current) || ts.isFunctionDeclaration(current)) &&
          current.name?.text === name) ||
        functionHasVarBinding(current, name)
      ) {
        return true;
      }
    }
    if (
      (ts.isBlock(current) || ts.isSourceFile(current)) &&
      current.statements.some((statement) => statementDeclaresName(statement, name))
    ) {
      return true;
    }
    if (
      ts.isCatchClause(current) &&
      current.variableDeclaration !== undefined &&
      bindingNameContains(current.variableDeclaration.name, name)
    ) {
      return true;
    }
    if (loopDeclaresName(current, name)) return true;
    current = current.parent;
  }
  return false;
}

function isUnshadowedGlobalContainer(node) {
  return (
    ts.isIdentifier(node) &&
    ['global', 'globalThis', 'self'].includes(node.text) &&
    !hasLexicalBinding(node, node.text)
  );
}

function prohibitedModuleName(moduleName) {
  return prohibitedModules.some(
    (prohibited) => moduleName === prohibited || moduleName.startsWith(prohibited),
  );
}

function prohibitedSpecifier(moduleName) {
  return prohibitedModuleName(moduleName) || /\.(?:css|less|sass|scss)$/.test(moduleName);
}

function stringModuleArgument(node) {
  const argument = node.arguments[0];
  return argument !== undefined && ts.isStringLiteralLike(argument) ? argument : null;
}

function inspectProductionFile(filePath, activeRepositoryRoot) {
  const file = sourceFile(filePath);
  const relative = repositoryPath(filePath, activeRepositoryRoot);
  const deadControls = [];
  const prohibitedRuntime = [];
  const controls = [];
  const handoffs = [];
  const links = [];
  const routeActions = [];
  const emptyBindings = emptyFunctionBindings(file);
  const jsxNames = new Set();

  const report = (list, node, message) => {
    list.push(`${relative}:${lineFor(file, node)} ${message}`);
  };

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const moduleName = node.moduleSpecifier.text;
      if (prohibitedSpecifier(moduleName)) {
        report(prohibitedRuntime, node.moduleSpecifier, `prohibited mobile import '${moduleName}'`);
      }
    }

    if (
      ts.isIdentifier(node) &&
      prohibitedGlobals.has(node.text) &&
      !hasLexicalBinding(node, node.text) &&
      !isPropertyNameIdentifier(node)
    ) {
      report(prohibitedRuntime, node, `prohibited DOM global '${node.text}'`);
    }

    if (
      ts.isStringLiteralLike(node) &&
      (node.text.includes('.dc.html') || /(?:^|\/)support\.js$/.test(node.text))
    ) {
      report(prohibitedRuntime, node, `prohibited design runtime '${node.text}'`);
    }

    if (ts.isCallExpression(node)) {
      const moduleArgument =
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? stringModuleArgument(node)
          : null;
      if (moduleArgument !== null && prohibitedSpecifier(moduleArgument.text)) {
        report(
          prohibitedRuntime,
          moduleArgument,
          `prohibited mobile import '${moduleArgument.text}'`,
        );
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'router' &&
        ['back', 'push', 'replace', 'setParams'].includes(node.expression.name.text)
      ) {
        routeActions.push(`${relative}:${lineFor(file, node)} router.${node.expression.name.text}`);
      }
      if (
        ts.isIdentifier(node.expression) &&
        ['goBackOrReplace', 'toRouterHref'].includes(node.expression.text)
      ) {
        routeActions.push(`${relative}:${lineFor(file, node)} ${node.expression.text}`);
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ((ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'mobileWebHandoff' &&
          node.expression.name.text === 'open') ||
          (ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'WebBrowser' &&
            node.expression.name.text.startsWith('open')))
      ) {
        handoffs.push(`${relative}:${lineFor(file, node)} ${node.expression.getText(file)}`);
      }
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      isUnshadowedGlobalContainer(node.expression) &&
      prohibitedGlobals.has(node.name.text)
    ) {
      report(prohibitedRuntime, node, `prohibited DOM global '${node.getText(file)}'`);
    }
    if (
      ts.isElementAccessExpression(node) &&
      isUnshadowedGlobalContainer(node.expression) &&
      node.argumentExpression !== undefined &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      prohibitedGlobals.has(node.argumentExpression.text)
    ) {
      report(prohibitedRuntime, node, `prohibited DOM global '${node.getText(file)}'`);
    }

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = jsxName(node.tagName);
      jsxNames.add(name);
      const onPress = jsxAttribute(node, 'onPress');
      const onLongPress = jsxAttribute(node, 'onLongPress');
      const onAction = jsxAttribute(node, 'onAction');
      const handler = onPress ?? onLongPress ?? onAction;
      const accessibilityRole = jsxAttribute(node, 'accessibilityRole');
      const role =
        accessibilityRole !== undefined && ts.isStringLiteral(accessibilityRole.initializer)
          ? accessibilityRole.initializer.text
          : null;
      const requiresHandler =
        name === 'Button' ||
        name === 'Pressable' ||
        name.startsWith('Touchable') ||
        role === 'button' ||
        (role === 'link' && name !== 'Link');
      if (requiresHandler || handler !== undefined) {
        const expression = handler === undefined ? null : attributeExpression(handler);
        controls.push(`${relative}:${lineFor(file, node)} ${name}`);
        if (handler === undefined || expression === null) {
          report(deadControls, node, `${name} has no action handler`);
        } else if (
          isNoopExpression(expression) ||
          (ts.isIdentifier(expression) &&
            (expression.text === 'undefined' || emptyBindings.has(expression.text)))
        ) {
          report(deadControls, expression, `${name} has a no-op action handler`);
        }
      }
      if (name === 'Link') {
        const href = jsxAttribute(node, 'href');
        links.push(`${relative}:${lineFor(file, node)} Link`);
        const hrefExpression = href === undefined ? null : attributeExpression(href);
        if (
          href === undefined ||
          href.initializer === undefined ||
          (ts.isStringLiteral(href.initializer) && href.initializer.text.trim() === '') ||
          (hrefExpression !== null && isNoopExpression(hrefExpression))
        ) {
          report(deadControls, node, 'Link has no href destination');
        }
      }
      if (role === 'link') {
        links.push(`${relative}:${lineFor(file, node)} accessibilityRole=link`);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(file);
  const titleOnlyPlaceholder =
    relative.startsWith('apps/mobile/app/') &&
    path.basename(relative) !== '_layout.tsx' &&
    path.basename(relative) !== 'index.tsx' &&
    path.basename(relative) !== '+native-intent.ts' &&
    jsxNames.has('Text') &&
    [...jsxNames].every((name) => ['AppScreen', 'Text', 'View'].includes(name)) &&
    controls.length === 0 &&
    handoffs.length === 0 &&
    links.length === 0 &&
    routeActions.length === 0;
  return {
    controls,
    deadControls,
    filePath: relative,
    handoffs,
    links,
    prohibitedRuntime,
    routeActions,
    titleOnlyPlaceholder,
  };
}

function inspectPackageAndArtifacts(activeMobileRoot, activeRepositoryRoot) {
  const findings = [];
  const packagePath = path.join(activeMobileRoot, 'package.json');
  if (fs.existsSync(packagePath)) {
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const dependencies = {
      ...(packageJson.dependencies ?? {}),
      ...(packageJson.devDependencies ?? {}),
    };
    for (const dependency of Object.keys(dependencies)) {
      if (
        prohibitedModules.some(
          (prohibited) => dependency === prohibited || dependency.startsWith(prohibited),
        )
      ) {
        findings.push(
          `${repositoryPath(packagePath, activeRepositoryRoot)} prohibited dependency '${dependency}'`,
        );
      }
    }
  }
  for (const file of discoverFiles(activeMobileRoot, () => true)) {
    const basename = path.basename(file);
    const relative = repositoryPath(file, activeRepositoryRoot);
    if (
      basename === 'support.js' ||
      /\.dc\.html$/.test(basename) ||
      /(?:^|\.)capacitor\.config\.(?:js|json|ts)$/.test(basename) ||
      /\.(?:css|less|sass|scss)$/.test(basename)
    ) {
      findings.push(`${relative} prohibited mobile runtime artifact`);
    }
  }
  return findings.sort();
}

export function auditNativeParity(options = {}) {
  const activeRepositoryRoot = options.repositoryRoot ?? repositoryRoot;
  const activeMobileRoot = options.mobileRoot ?? mobileRoot;
  const sections = options.sections ?? nativeParitySections;
  const gates = options.gates ?? nativeParityGates;
  const productionRoots = [path.join(activeMobileRoot, 'app'), path.join(activeMobileRoot, 'src')];
  const routes = productionRoutes(activeMobileRoot, activeRepositoryRoot);
  const mappedRoutes = sections.flatMap((section) => section.routes).sort();
  const routeSet = new Set(routes);
  const mappedRouteSet = new Set(mappedRoutes);
  const missingRoutes = routes.filter((route) => !mappedRouteSet.has(route));
  const unexpectedRoutes = mappedRoutes.filter((route) => !routeSet.has(route));
  const duplicateRoutes = mappedRoutes.filter(
    (route, index) => mappedRoutes.indexOf(route) !== index,
  );
  const malformedSections = sections
    .filter((section) => {
      const complete = section.state === 'complete';
      return (
        section.routes.length === 0 ||
        section.roles.length === 0 ||
        section.offline.trim().length === 0 ||
        !Array.isArray(section.requiredControls) ||
        (complete &&
          (section.controls.length === 0 ||
            section.backendSources.length === 0 ||
            section.qaEvidence.length === 0 ||
            section.requiredControls.length > 0)) ||
        (!complete && section.requiredControls.length === 0)
      );
    })
    .map((section) => section.key);
  const missingLedgerFiles = sections
    .flatMap((section) => [...section.backendSources, ...section.qaEvidence])
    .filter((file) => !fs.existsSync(path.join(activeRepositoryRoot, file)))
    .sort();
  const orphanProductionModules = findOrphanProductionModules(
    activeMobileRoot,
    activeRepositoryRoot,
  );
  const inspected = productionRoots
    .flatMap((root) => discoverFiles(root, (file) => /\.(?:[cm]?js|jsx|ts|tsx)$/.test(file)))
    .map((file) => inspectProductionFile(file, activeRepositoryRoot));
  const deadControls = inspected.flatMap((result) => result.deadControls).sort();
  const prohibitedRuntime = [
    ...inspected.flatMap((result) => result.prohibitedRuntime),
    ...inspectPackageAndArtifacts(activeMobileRoot, activeRepositoryRoot),
  ].sort();
  const controlCount = inspected.reduce((sum, result) => sum + result.controls.length, 0);
  const handoffCount = inspected.reduce((sum, result) => sum + result.handoffs.length, 0);
  const linkCount = inspected.reduce((sum, result) => sum + result.links.length, 0);
  const routeActionCount = inspected.reduce((sum, result) => sum + result.routeActions.length, 0);
  const placeholderRoutes = inspected
    .filter((result) => result.titleOnlyPlaceholder)
    .map((result) => result.filePath)
    .sort();
  const incompleteRouteSet = new Set(
    sections.filter((section) => section.state !== 'complete').flatMap((section) => section.routes),
  );
  const unaccountedPlaceholders = placeholderRoutes.filter(
    (route) => !incompleteRouteSet.has(route),
  );
  const incompleteSections = sections
    .filter((section) => section.state !== 'complete')
    .map((section) => section.key);
  const gatedSections = gates.filter((gate) => gate.state !== 'complete').map((gate) => gate.key);
  const structuralFailure =
    missingRoutes.length > 0 ||
    unexpectedRoutes.length > 0 ||
    duplicateRoutes.length > 0 ||
    malformedSections.length > 0 ||
    deadControls.length > 0 ||
    orphanProductionModules.length > 0 ||
    prohibitedRuntime.length > 0 ||
    missingLedgerFiles.length > 0 ||
    unaccountedPlaceholders.length > 0;

  return {
    controlCount,
    deadControls,
    duplicateRoutes,
    gatedSections,
    handoffCount,
    incompleteSections,
    linkCount,
    malformedSections,
    missingLedgerFiles,
    missingRoutes,
    orphanProductionModules,
    prohibitedRuntime,
    placeholderRoutes,
    releaseReady:
      !structuralFailure && gatedSections.length === 0 && incompleteSections.length === 0,
    routeCount: routes.length,
    routeActionCount,
    sectionCount: sections.length,
    unaccountedPlaceholders,
    unexpectedRoutes,
  };
}

function runCli() {
  const report = auditNativeParity();
  const json = process.argv.includes('--json');
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    process.stdout.write(
      `Native parity: ${report.routeCount} routes, ${report.controlCount} controls, ${report.gatedSections.length} release gates.\n`,
    );
  }
  if (
    report.missingRoutes.length > 0 ||
    report.unexpectedRoutes.length > 0 ||
    report.duplicateRoutes.length > 0 ||
    report.malformedSections.length > 0 ||
    report.deadControls.length > 0 ||
    report.orphanProductionModules.length > 0 ||
    report.prohibitedRuntime.length > 0 ||
    report.missingLedgerFiles.length > 0 ||
    report.unaccountedPlaceholders.length > 0 ||
    (process.argv.includes('--require-complete') && !report.releaseReady)
  ) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli();
}
