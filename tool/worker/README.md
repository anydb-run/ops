# Worker 提交检查

- 在仓库根目录运行 `bun install`，安装开发依赖并启用 [pre-commit](../../.githooks/pre-commit)。
- 暂存 Worker 的 `.js` 或 `.sql` 变更后，提交时自动检查相关 Worker。新增、修改、删除和跨目录重命名都会触发。发现未使用的函数时，打印文件、行号和函数名，以状态码 1 阻止提交。
- 手动检查用 `./tool/worker/unused.js`，检查全部 Worker 用 `./tool/worker/unused.js --all`。两者都读取 Git 暂存区。修复后需重新暂存相关文件。
- [暂存区读取](./staged.js)按 `cf/<路径>/src/` 和 `wrangler.js` 识别 Worker，支持多级路径。每个 Worker 单独检查，跳过 `cf/_/` 的公共模块和模板。
- [JS 检查](./scan.js)只从 `src/index.js` 和 `wrangler.js` 追踪函数声明、箭头函数和函数表达式。仅供测试的封装和数据放在仓库根目录的 `test/`。测试中的 JS 引用和 SQL 调用都不能让生产函数通过检查。
- [SQL 检查](./sql.js)追踪 Worker 中的 SQL 字符串、函数之间的调用及触发器、视图等引用。无入口的循环调用会被报告。
- 静态检查无法可靠推断运行时拼接的函数名。尽量使用字面量导入和带模式名的 SQL 调用。重载按参数数量和默认值匹配，无法区分仅参数类型不同的重载。
- 运行 `bun test test/workerUnused.test.js` 验证检查逻辑和提交拦截。
