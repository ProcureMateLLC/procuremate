// query-string 7 expects a CommonJS function. Keep its API while using upstream's
// maintained decoder (MIT): https://github.com/SamVerschueren/decode-uri-component.
// Node 24 can require ESM; Metro transforms the upstream default export for mobile.
module.exports = require('decode-uri-component-upstream').default;
