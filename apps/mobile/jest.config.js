const expoPreset = require('jest-expo/jest-preset');

module.exports = {
  preset: 'jest-expo',
  // query-string's compatibility adapter loads the patched ESM decoder.
  transformIgnorePatterns: expoPreset.transformIgnorePatterns.map((pattern) =>
    pattern.replace('/node_modules/(?!(', '/node_modules/(?!(decode-uri-component-upstream|'),
  ),
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
};
