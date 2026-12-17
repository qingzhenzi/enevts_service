// 生产入口：加载 bytenode 编译后的 V8 字节码，不携带 TypeScript/JS 源码。
require('bytenode')
require('./dist/server.jsc')
