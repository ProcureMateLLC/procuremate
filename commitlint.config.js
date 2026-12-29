/**
 * Conventional Commits enforcement.
 * https://www.conventionalcommits.org/en/v1.0.0/
 *
 * Allowed types match what we already use in this repo:
 *   feat, fix, docs, ci, chore, refactor, test, perf, style, build, revert
 *
 * Required scopes are NOT enforced (would be noisy for one-off commits),
 * but PR titles are enforced via .github/workflows/pr-lint.yml since the
 * squash-merge default uses the PR title as the commit message.
 */
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'subject-case': [0], // allow any case in subject
    'header-max-length': [2, 'always', 100],
    'body-max-line-length': [1, 'always', 100], // warn, don't error
    'type-enum': [
      2,
      'always',
      [
        'feat',
        'fix',
        'docs',
        'ci',
        'chore',
        'refactor',
        'test',
        'perf',
        'style',
        'build',
        'revert',
      ],
    ],
  },
};
