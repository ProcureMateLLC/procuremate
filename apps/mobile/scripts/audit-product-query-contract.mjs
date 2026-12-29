import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const REQUIRED_FAMILIES = [
  'today',
  'actions',
  'inventory',
  'inventory-item',
  'locations',
  'timeline',
  'reports',
  'requests',
  'request',
  'receiving',
  'receiving-detail',
  'receiving-exceptions',
  'notifications',
  'notification',
  'chat-threads',
  'chat-thread',
  'ai-usage',
  'invoices',
  'invoice',
  'review',
  'review-item',
  'review-extras',
  'recount',
  'cameras',
  'camera-setup',
  'room-qr',
  'suppliers',
  'team',
  'billing',
  'notification-rules',
  'shopping',
  'item-buying',
  'item-offers',
  'ordering-context',
  'retailer-orders',
];
const ADAPTER_BY_FAMILY = new Map([
  ['today', 'loadToday'],
  ['actions', 'loadActions'],
  ['inventory', 'loadInventory'],
  ['inventory-item', 'loadItemDetail'],
  ['locations', 'loadLocations'],
  ['timeline', 'loadTimeline'],
  ['reports', 'loadReports'],
  ['requests', 'loadRequests'],
  ['request', 'loadRequestDetail'],
  ['receiving', 'loadReceiving'],
  ['receiving-detail', 'loadReceivingDetail'],
  ['receiving-exceptions', 'loadDeliveryExceptions'],
  ['notifications', 'loadNotifications'],
  ['notification', 'loadNotificationDetail'],
  ['chat-threads', 'loadChatThreads'],
  ['chat-thread', 'loadChatThread'],
  ['ai-usage', 'loadAiUsage'],
  ['invoices', 'loadInvoices'],
  ['invoice', 'loadInvoiceDetail'],
  ['review', 'loadReviewPage'],
  ['review-item', 'loadReviewItem'],
  // A camera card's add and unit switch: a route of its own (installed builds
  // parse the review item `.strict()`), so its own family and adapter.
  ['review-extras', 'loadReviewExtras'],
  // Bound ahead of its first consumer (the recount screen): the family joins
  // REQUIRED_FAMILIES with that screen, and the "unexpected families" check
  // makes forgetting impossible.
  ['recount', 'loadRecountPlan'],
  ['cameras', 'loadCameraStatus'],
  ['camera-setup', 'loadPhoneSetupOptions'],
  ['room-qr', 'loadRoomQr'],
  ['suppliers', 'loadSuppliers'],
  ['team', 'loadTeam'],
  ['billing', 'loadBilling'],
  ['notification-rules', 'loadNotificationRules'],
  // Restock: each new /api/mobile read is its own family, so the item's
  // buying section, the metered live store comparison and the two checkout
  // reads cannot borrow one another's adapter.
  ['shopping', 'loadShopping'],
  ['item-buying', 'loadItemBuying'],
  ['item-offers', 'loadItemOffers'],
  ['ordering-context', 'loadOrderingContext'],
  ['retailer-orders', 'loadRetailerOrders'],
]);
const ADAPTER_MODULE_BY_FAMILY = new Map([
  ['today', '../../lib/api/today'],
  ['actions', '../../lib/api/actions'],
  ['inventory', '../../lib/api/inventory'],
  ['inventory-item', '../../lib/api/inventory'],
  ['locations', '../../lib/api/locations'],
  ['timeline', '../../lib/api/timeline'],
  ['reports', '../../lib/api/reports'],
  ['requests', '../../lib/api/requests'],
  ['request', '../../lib/api/requests'],
  ['receiving', '../../lib/api/receiving'],
  ['receiving-detail', '../../lib/api/receiving'],
  ['receiving-exceptions', '../../lib/api/delivery-exceptions'],
  ['notifications', '../../lib/api/notifications'],
  ['notification', '../../lib/api/notifications'],
  ['chat-threads', '../../lib/api/chat'],
  ['chat-thread', '../../lib/api/chat'],
  ['ai-usage', '../../lib/api/ai-usage'],
  ['invoices', '../../lib/api/invoices'],
  ['invoice', '../../lib/api/invoices'],
  ['review', '../../lib/api/review'],
  ['review-item', '../../lib/api/review'],
  ['review-extras', '../../lib/api/review'],
  ['recount', '../../lib/api/recount'],
  ['cameras', '../../lib/api/cameras'],
  ['camera-setup', '../../lib/api/phone-camera-setup'],
  ['room-qr', '../../lib/api/room-qr'],
  ['suppliers', '../../lib/api/suppliers'],
  ['team', '../src/lib/api/team'],
  ['billing', '../src/lib/api/billing'],
  ['notification-rules', '../src/lib/api/notification-rules'],
  ['shopping', '../../lib/api/shopping'],
  ['item-buying', '../../lib/api/buying'],
  ['item-offers', '../../lib/api/buying'],
  ['ordering-context', '../../lib/api/ordering'],
  ['retailer-orders', '../../lib/api/ordering'],
]);
const PROVIDER_PATH_SUFFIX = '/src/providers/session-bootstrap-provider.tsx';
const QUERY_KEY_PATH_SUFFIX = '/src/lib/query/query-key.ts';
const INVALIDATION_PATH_SUFFIX = '/src/lib/query/invalidation.ts';
const HOME_SCREEN_PATH_SUFFIX = '/src/features/home/home-screen.tsx';
const PROVIDER_QUERY_KEY_MODULE = '../lib/query/query-key';
const INVALIDATION_PLAN_NAMES = new Set([
  'mobileInvalidationPlan',
  'mobileProposalInvalidationPlan',
]);
const CACHE_METHODS = new Set([
  'getQueryData',
  'setQueryData',
  'fetchQuery',
  'prefetchQuery',
  'ensureQueryData',
  'invalidateQueries',
  'resetQueries',
  'refetchQueries',
  'removeQueries',
  'cancelQueries',
]);

export function auditProductQueryContract(files, options = {}) {
  const requiredFamilies = [...(options.requiredFamilies ?? REQUIRED_FAMILIES)];
  const diagnostics = [];
  const families = new Set();
  const rootPurgeCalls = [];

  for (const file of files) {
    const filePath = typeof file === 'string' ? file : file.filePath;
    const source = typeof file === 'string' ? fs.readFileSync(file, 'utf8') : file.source;
    const sourceFile = ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.Latest,
      true,
      filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const providerHasApprovedRootImport = hasApprovedProviderRootImport(sourceFile, filePath);

    if (filePath.endsWith(PROVIDER_PATH_SUFFIX) && !providerHasApprovedRootImport) {
      diagnostics.push(
        `${filePath} must import mobileProductQueryRootKey from '${PROVIDER_QUERY_KEY_MODULE}'`,
      );
    }

    const report = (node, message) => {
      const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      diagnostics.push(`${filePath}:${location.line + 1}:${location.character + 1} ${message}`);
    };

    const visit = (node) => {
      if (ts.isCallExpression(node) && isIdentifierCall(node, 'mobileProductQueryKey')) {
        if (isCanonicalInvalidationFactoryCall(node, filePath)) {
          ts.forEachChild(node, visit);
          return;
        }
        if (!hasExactBootstrapScope(node.arguments[0], sourceFile)) {
          report(
            node,
            'mobileProductQueryKey first argument must be the exact bootstrap identity literal',
          );
        }
        const resource = node.arguments[1];
        if (resource === undefined || !ts.isStringLiteral(resource)) {
          report(
            resource ?? node,
            'mobileProductQueryKey resource family must be a string literal',
          );
        } else {
          families.add(resource.text);
        }
      }

      if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'queryKey') {
        if (
          !isRootPurgeQueryKey(node) &&
          !isIdentifierCall(node.initializer, 'mobileProductQueryKey') &&
          !isApprovedPlanMappedProperty(node, sourceFile)
        ) {
          report(node.initializer, 'queryKey must be a direct mobileProductQueryKey call');
        }
      }

      if (
        ts.isIdentifier(node) &&
        node.text === 'mobileProductQueryRootKey' &&
        !isCanonicalRootDefinition(node, filePath, sourceFile) &&
        !isCanonicalFactorySpread(node, filePath) &&
        !isApprovedProviderRootImport(node, filePath, sourceFile) &&
        !isExactProviderRootCall(node, filePath, providerHasApprovedRootImport)
      ) {
        report(node, 'root query key is allowed only for the provider cancel-then-remove purge');
      }

      if (ts.isCallExpression(node)) {
        const method = cacheMethodName(node);
        if (method !== null && CACHE_METHODS.has(method)) {
          const queryKey = queryKeyProperty(node.arguments[0]);
          if (queryKey === null) {
            if (
              !isIdentifierCall(node.arguments[0], 'mobileProductQueryKey') &&
              !isApprovedPlanMappedCacheCall(node, sourceFile)
            ) {
              report(node, `${method} must use a direct scoped mobileProductQueryKey`);
            }
          } else if (queryKey.initializer.getText(sourceFile) === 'mobileProductQueryRootKey') {
            rootPurgeCalls.push({ filePath, method });
          } else if (
            !isIdentifierCall(queryKey.initializer, 'mobileProductQueryKey') &&
            !isApprovedPlanMappedCacheCall(node, sourceFile)
          ) {
            report(
              queryKey.initializer,
              `${method} must use a direct scoped mobileProductQueryKey`,
            );
          }
        }

        if (isIdentifierCall(node, 'useQuery') || isIdentifierCall(node, 'useInfiniteQuery')) {
          const optionsObject = unwrapObject(node.arguments[0]);
          if (optionsObject !== null) {
            validateQueryFunction(optionsObject, report, filePath, sourceFile);
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  validateRootPurge(rootPurgeCalls, diagnostics);
  const sortedFamilies = [...families].sort(
    (left, right) => requiredFamilies.indexOf(left) - requiredFamilies.indexOf(right),
  );
  const missing = requiredFamilies.filter((family) => !families.has(family));
  const unexpected = [...families].filter((family) => !requiredFamilies.includes(family)).sort();
  if (missing.length > 0) diagnostics.push(`missing product query families: ${missing.join(', ')}`);
  if (unexpected.length > 0) {
    diagnostics.push(`unexpected product query families: ${unexpected.join(', ')}`);
  }

  return { diagnostics, families: sortedFamilies, ok: diagnostics.length === 0 };
}

function validateQueryFunction(optionsObject, report, filePath, sourceFile) {
  const queryFn = optionsObject.properties.find(
    (property) => ts.isPropertyAssignment(property) && propertyName(property.name) === 'queryFn',
  );
  if (
    queryFn === undefined ||
    !ts.isPropertyAssignment(queryFn) ||
    !ts.isArrowFunction(queryFn.initializer)
  ) {
    report(queryFn ?? optionsObject, 'queryFn must be an arrow that destructures signal');
    return;
  }
  const firstParameter = queryFn.initializer.parameters[0];
  if (
    firstParameter === undefined ||
    !ts.isObjectBindingPattern(firstParameter.name) ||
    !firstParameter.name.elements.some((element) => element.name.getText() === 'signal')
  ) {
    report(queryFn.initializer, 'queryFn must be an arrow that destructures signal');
    return;
  }
  const family = productFamily(optionsObject);
  const adapterName = family === null ? undefined : ADAPTER_BY_FAMILY.get(family);
  const adapterModule = family === null ? undefined : ADAPTER_MODULE_BY_FAMILY.get(family);
  const adapterCall = directlyReturnedCall(queryFn.initializer.body);
  if (
    family === 'today' &&
    filePath.endsWith(HOME_SCREEN_PATH_SUFFIX) &&
    isExactTodaySnapshotQuery(queryFn.initializer)
  ) {
    if (hasCanonicalTodayDefaultAdapter(sourceFile)) return;
    report(
      queryFn.initializer,
      'Home snapshot query must default to the canonical loadToday import',
    );
    return;
  }
  const adapterIsLocallyShadowed =
    adapterName !== undefined && hasLocalValueDeclaration(sourceFile, adapterName);
  const adapterHasCanonicalImport =
    adapterName !== undefined &&
    (adapterModule === undefined || hasExactNamedImport(sourceFile, adapterName, adapterModule));
  if (
    adapterName !== undefined &&
    !adapterIsLocallyShadowed &&
    adapterHasCanonicalImport &&
    adapterCall !== null &&
    ts.isIdentifier(adapterCall.expression) &&
    adapterCall.expression.text === adapterName &&
    adapterCall.arguments.some(isExactSignalObject)
  ) {
    return;
  }
  if (!adapterHasCanonicalImport && adapterName !== undefined) {
    report(queryFn.initializer, `queryFn adapter must be the canonical ${adapterName} import`);
    return;
  }
  if (adapterIsLocallyShadowed) {
    report(
      queryFn.initializer,
      `queryFn adapter must be the imported ${adapterName} binding, not a local shadow`,
    );
    return;
  }
  report(
    queryFn.initializer,
    'queryFn must pass { signal } to its adapter and return that exact adapter call directly',
  );
}

function productFamily(optionsObject) {
  const queryKey = optionsObject.properties.find(
    (property) => ts.isPropertyAssignment(property) && propertyName(property.name) === 'queryKey',
  );
  if (
    queryKey === undefined ||
    !ts.isPropertyAssignment(queryKey) ||
    !isIdentifierCall(queryKey.initializer, 'mobileProductQueryKey')
  ) {
    return null;
  }
  const family = queryKey.initializer.arguments[1];
  return family !== undefined && ts.isStringLiteral(family) ? family.text : null;
}

function directlyReturnedCall(body) {
  if (ts.isCallExpression(body)) return body;
  if (!ts.isBlock(body)) return null;
  const returns = body.statements.filter(ts.isReturnStatement);
  if (returns.length !== 1) return null;
  const expression = returns[0].expression;
  return expression !== undefined && ts.isCallExpression(expression) ? expression : null;
}

function isExactSignalObject(node) {
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.length === 1 &&
    ts.isShorthandPropertyAssignment(node.properties[0]) &&
    node.properties[0].name.text === 'signal'
  );
}

function hasExactBootstrapScope(argument, sourceFile) {
  if (argument === undefined) return false;
  if (ts.isObjectLiteralExpression(argument)) return isExactBootstrapScopeObject(argument);
  return ts.isIdentifier(argument) && isExactImmutableScopeAlias(argument, sourceFile);
}

function isExactBootstrapScopeObject(argument) {
  if (argument.properties.length !== 2) return false;
  const values = new Map();
  for (const property of argument.properties) {
    if (!ts.isPropertyAssignment(property)) return false;
    values.set(propertyName(property.name), property.initializer.getText());
  }
  return (
    values.get('userId') === 'bootstrap.user.id' &&
    values.get('organizationId') === 'bootstrap.organization.id'
  );
}

function isExactImmutableScopeAlias(argument, sourceFile) {
  const declarations = [];
  let modified = false;

  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === argument.text) {
      if (ts.isVariableDeclaration(node.parent) && node.parent.name === node) {
        declarations.push(node.parent);
      }
      modified ||= isWrittenIdentifier(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (modified || declarations.length !== 1) return false;
  const declaration = declarations[0];
  const declarationList = declaration.parent;
  return (
    ts.isVariableDeclarationList(declarationList) &&
    (declarationList.flags & ts.NodeFlags.Const) !== 0 &&
    declaration.pos < argument.pos &&
    declaration.initializer !== undefined &&
    ts.isObjectLiteralExpression(declaration.initializer) &&
    isExactBootstrapScopeObject(declaration.initializer)
  );
}

function isWrittenIdentifier(node) {
  let target = node;
  while (ts.isPropertyAccessExpression(target.parent) && target.parent.expression === target) {
    target = target.parent;
  }
  const parent = target.parent;
  if (ts.isBinaryExpression(parent) && parent.left === target) {
    return (
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    );
  }
  return (
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken)
  );
}

function isExactTodaySnapshotQuery(queryFunction) {
  const adapterCalls = [];
  const visit = (node) => {
    if (isIdentifierCall(node, 'loadToday')) adapterCalls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(queryFunction.body);
  if (adapterCalls.length !== 1) return false;
  const call = adapterCalls[0];
  const awaited = call.parent;
  return (
    call.arguments.some(isExactSignalObject) &&
    ts.isAwaitExpression(awaited) &&
    ts.isVariableDeclaration(awaited.parent) &&
    awaited.parent.initializer === awaited &&
    ts.isIdentifier(awaited.parent.name) &&
    awaited.parent.name.text === 'today'
  );
}

function hasCanonicalTodayDefaultAdapter(sourceFile) {
  if (
    !hasExactNamedImportBinding(
      sourceFile,
      'loadToday',
      'loadTodayFromApi',
      '../../lib/api/today',
    ) ||
    hasLocalValueDeclaration(sourceFile, 'loadTodayFromApi')
  ) {
    return false;
  }
  const liveHome = sourceFile.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'LiveHomeScreen',
  );
  if (liveHome === undefined || !ts.isFunctionDeclaration(liveHome)) return false;
  const firstParameter = liveHome.parameters[0];
  if (firstParameter === undefined || !ts.isObjectBindingPattern(firstParameter.name)) return false;
  const loadTodayBinding = firstParameter.name.elements.find(
    (element) => ts.isIdentifier(element.name) && element.name.text === 'loadToday',
  );
  if (
    loadTodayBinding?.initializer === undefined ||
    !ts.isArrowFunction(loadTodayBinding.initializer) ||
    loadTodayBinding.initializer.parameters.length !== 1
  ) {
    return false;
  }
  const defaultAdapter = loadTodayBinding.initializer;
  const options = defaultAdapter.parameters[0];
  const call = directlyReturnedCall(defaultAdapter.body);
  return (
    options !== undefined &&
    ts.isIdentifier(options.name) &&
    options.name.text === 'options' &&
    call !== null &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === 'loadTodayFromApi' &&
    call.arguments.length === 1 &&
    ts.isIdentifier(call.arguments[0]) &&
    call.arguments[0].text === 'options'
  );
}

function hasLocalValueDeclaration(sourceFile, name) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function isCanonicalInvalidationFactoryCall(node, filePath) {
  if (!filePath.endsWith(INVALIDATION_PATH_SUFFIX)) return false;
  const callback = node.parent;
  if (
    !ts.isArrowFunction(callback) ||
    callback.body !== node ||
    callback.parameters.length !== 1 ||
    !ts.isIdentifier(callback.parameters[0].name) ||
    callback.parameters[0].name.text !== 'segment'
  ) {
    return false;
  }
  const mapCall = callback.parent;
  if (
    !ts.isCallExpression(mapCall) ||
    !ts.isPropertyAccessExpression(mapCall.expression) ||
    mapCall.expression.name.text !== 'map' ||
    mapCall.arguments.length !== 1 ||
    mapCall.arguments[0] !== callback
  ) {
    return false;
  }
  const familyAccess = mapCall.expression.expression;
  if (
    !ts.isElementAccessExpression(familyAccess) ||
    !ts.isIdentifier(familyAccess.expression) ||
    familyAccess.expression.text !== 'invalidationFamilies' ||
    familyAccess.argumentExpression === undefined ||
    !ts.isIdentifier(familyAccess.argumentExpression) ||
    familyAccess.argumentExpression.text !== 'action'
  ) {
    return false;
  }
  const functionDeclaration = nearestAncestor(mapCall, ts.isFunctionDeclaration);
  return (
    functionDeclaration !== null &&
    functionDeclaration.name?.text === 'mobileInvalidationPlan' &&
    functionDeclaration.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    ) === true &&
    functionDeclaration.parameters.length === 2 &&
    ts.isIdentifier(functionDeclaration.parameters[0].name) &&
    functionDeclaration.parameters[0].name.text === 'scope' &&
    ts.isIdentifier(functionDeclaration.parameters[1].name) &&
    functionDeclaration.parameters[1].name.text === 'action' &&
    node.arguments.length === 2 &&
    ts.isIdentifier(node.arguments[0]) &&
    node.arguments[0].text === 'scope' &&
    ts.isIdentifier(node.arguments[1]) &&
    node.arguments[1].text === 'segment'
  );
}

function isApprovedPlanMappedProperty(property, sourceFile) {
  if (!ts.isIdentifier(property.initializer)) return false;
  const object = property.parent;
  const cacheCall = object.parent;
  return (
    ts.isObjectLiteralExpression(object) &&
    ts.isCallExpression(cacheCall) &&
    isApprovedPlanMappedCacheCall(cacheCall, sourceFile)
  );
}

function isApprovedPlanMappedCacheCall(cacheCall, sourceFile) {
  if (cacheMethodName(cacheCall) !== 'invalidateQueries') return false;
  const options = unwrapObject(cacheCall.arguments[0]);
  if (options === null || options.properties.length !== 1) return false;
  const queryKey = options.properties[0];
  const keyName =
    ts.isShorthandPropertyAssignment(queryKey) && ts.isIdentifier(queryKey.name)
      ? queryKey.name
      : ts.isPropertyAssignment(queryKey) && ts.isIdentifier(queryKey.initializer)
        ? queryKey.initializer
        : null;
  if (keyName === null) return false;

  const callback = nearestAncestor(cacheCall, ts.isArrowFunction);
  if (
    callback === null ||
    callback.parameters.length !== 1 ||
    !ts.isIdentifier(callback.parameters[0].name) ||
    callback.parameters[0].name.text !== keyName.text ||
    !isDirectArrowBody(cacheCall, callback.body)
  ) {
    return false;
  }
  const mapCall = callback.parent;
  if (
    !ts.isCallExpression(mapCall) ||
    !ts.isPropertyAccessExpression(mapCall.expression) ||
    mapCall.expression.name.text !== 'map' ||
    mapCall.arguments.length !== 1 ||
    mapCall.arguments[0] !== callback
  ) {
    return false;
  }
  const planCall = mapCall.expression.expression;
  return (
    ts.isCallExpression(planCall) &&
    ts.isIdentifier(planCall.expression) &&
    INVALIDATION_PLAN_NAMES.has(planCall.expression.text) &&
    hasExactInvalidationPlanImport(sourceFile, planCall.expression.text) &&
    hasExactBootstrapScope(planCall.arguments[0], sourceFile)
  );
}

function hasExactInvalidationPlanImport(sourceFile, name) {
  return hasExactNamedImport(sourceFile, name, '../../lib/query/invalidation');
}

function hasExactNamedImport(sourceFile, name, modulePath) {
  return hasExactNamedImportBinding(sourceFile, name, name, modulePath);
}

function hasExactNamedImportBinding(sourceFile, importedName, localName, modulePath) {
  return sourceFile.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== modulePath
    ) {
      return false;
    }
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (element) =>
          (element.propertyName?.text ?? element.name.text) === importedName &&
          element.name.text === localName,
      )
    );
  });
}

function isDirectArrowBody(call, body) {
  if (body === call) return true;
  return ts.isParenthesizedExpression(body) && body.expression === call;
}

function nearestAncestor(node, predicate) {
  let current = node.parent;
  while (current !== undefined) {
    if (predicate(current)) return current;
    current = current.parent;
  }
  return null;
}

function queryKeyProperty(argument) {
  const object = unwrapObject(argument);
  if (object === null) return null;
  const property = object.properties.find(
    (candidate) =>
      ts.isPropertyAssignment(candidate) && propertyName(candidate.name) === 'queryKey',
  );
  return property !== undefined && ts.isPropertyAssignment(property) ? property : null;
}

function unwrapObject(node) {
  return node !== undefined && ts.isObjectLiteralExpression(node) ? node : null;
}

function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText();
}

function isIdentifierCall(node, name) {
  return (
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name
  );
}

function cacheMethodName(node) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : null;
}

function isRootPurgeQueryKey(property) {
  return property.initializer.getText() === 'mobileProductQueryRootKey';
}

function isCanonicalRootDefinition(node, filePath, sourceFile) {
  if (!filePath.endsWith(QUERY_KEY_PATH_SUFFIX)) return false;
  const declaration = node.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.name !== node) return false;
  const declarationList = declaration.parent;
  const statement = declarationList.parent;
  const initializer = declaration.initializer;
  return (
    ts.isVariableDeclarationList(declarationList) &&
    (declarationList.flags & ts.NodeFlags.Const) !== 0 &&
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ===
      true &&
    initializer !== undefined &&
    ts.isAsExpression(initializer) &&
    initializer.type.getText(sourceFile) === 'const' &&
    ts.isArrayLiteralExpression(initializer.expression) &&
    initializer.expression.elements.length === 2 &&
    ts.isStringLiteral(initializer.expression.elements[0]) &&
    initializer.expression.elements[0].text === 'mobile' &&
    ts.isStringLiteral(initializer.expression.elements[1]) &&
    initializer.expression.elements[1].text === 'product'
  );
}

function isCanonicalFactorySpread(node, filePath) {
  return (
    filePath.endsWith(QUERY_KEY_PATH_SUFFIX) &&
    ts.isSpreadElement(node.parent) &&
    ts.isArrayLiteralExpression(node.parent.parent) &&
    ts.isReturnStatement(node.parent.parent.parent) &&
    ts.isBlock(node.parent.parent.parent.parent) &&
    ts.isFunctionDeclaration(node.parent.parent.parent.parent.parent) &&
    node.parent.parent.parent.parent.parent.name?.text === 'mobileProductQueryKey'
  );
}

function isApprovedProviderRootImport(node, filePath, sourceFile) {
  if (!filePath.endsWith(PROVIDER_PATH_SUFFIX)) return false;
  if (
    ts.isImportSpecifier(node.parent) &&
    node.parent.name === node &&
    node.parent.propertyName === undefined
  ) {
    const declaration = node.parent.parent.parent.parent;
    return (
      ts.isImportDeclaration(declaration) &&
      ts.isStringLiteral(declaration.moduleSpecifier) &&
      declaration.moduleSpecifier.text === PROVIDER_QUERY_KEY_MODULE &&
      node.getText(sourceFile) === 'mobileProductQueryRootKey'
    );
  }
  return false;
}

function hasApprovedProviderRootImport(sourceFile, filePath) {
  if (!filePath.endsWith(PROVIDER_PATH_SUFFIX)) return false;
  let found = false;
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === 'mobileProductQueryRootKey') {
      found ||= isApprovedProviderRootImport(node, filePath, sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function isExactProviderRootCall(node, filePath, providerHasApprovedRootImport) {
  if (!providerHasApprovedRootImport || !filePath.endsWith(PROVIDER_PATH_SUFFIX)) return false;
  const queryKey = node.parent;
  if (
    !ts.isPropertyAssignment(queryKey) ||
    propertyName(queryKey.name) !== 'queryKey' ||
    queryKey.initializer !== node
  ) {
    return false;
  }
  const object = queryKey.parent;
  const call = object.parent;
  if (!ts.isObjectLiteralExpression(object) || !ts.isCallExpression(call)) return false;
  if (call.arguments[0] !== object || object.properties.length !== 1) return false;
  if (
    !ts.isPropertyAccessExpression(call.expression) ||
    !ts.isIdentifier(call.expression.expression) ||
    call.expression.expression.text !== 'queryClient'
  ) {
    return false;
  }
  const method = cacheMethodName(call);
  return method === 'cancelQueries' || method === 'removeQueries';
}

function validateRootPurge(calls, diagnostics) {
  const providerCalls = calls.filter((call) => call.filePath.endsWith(PROVIDER_PATH_SUFFIX));
  const methods = providerCalls.map((call) => call.method);
  if (methods.length !== 2 || methods[0] !== 'cancelQueries' || methods[1] !== 'removeQueries') {
    diagnostics.push(
      `${providerCalls[0]?.filePath ?? 'session-bootstrap-provider.tsx'} root purge must contain exactly cancelQueries then removeQueries`,
    );
  }
}

function discoverProductionFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const resolved = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(resolved);
      // Normalized to forward slashes: every approved-exception check below
      // matches on a `/src/...` suffix, which `path.join` never produces on
      // Windows. Unnormalized, those checks silently miss and the audit reports
      // the provider, query-key, invalidation and home-screen exemptions as
      // violations — but only on a Windows machine, never in CI.
      else if (/\.tsx?$/.test(entry.name)) files.push(resolved.split(path.sep).join('/'));
    }
  };
  visit(path.join(root, 'app'));
  visit(path.join(root, 'src'));
  return files.sort();
}

const isCli =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isCli) {
  const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = auditProductQueryContract(discoverProductionFiles(mobileRoot));
  if (!result.ok) {
    process.stderr.write(`${result.diagnostics.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Product query contract passed for ${result.families.length} families: ${result.families.join(', ')}\n`,
    );
  }
}
