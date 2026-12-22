# JS 代码规范与审查指南

## 1. 运行时与现代语法

- 命令行入口首行加 shebang（如 `#!/usr/bin/env bun`），并赋予可执行权限
- 入口与被 import 的模块分开：可执行入口带 shebang、有可执行权限；供 import 的模块不带 shebang、权限 100644
- 用 `import.meta.dirname` 取当前目录，禁用 `__dirname`、`__filename` 和 `fileURLToPath(import.meta.url)`
- 读写文本用 `@1-/read`、`@3-/write`（缺少依赖时执行 `bun i` 安装），二进制用 `fs/promises`
- 优先现代语法：`replaceAll()`、`??`、`?.`，但不过度使用，禁止为不可能发生的情况兜底

## 2. 设计与代码风格

- 设计原则：模块高内聚、接口低耦合，禁用 `class`，以纯函数和单向数据流管道组织逻辑
- 拆分与组合：单函数只做一件事，逻辑变长或嵌套加深即拆分，用组合代替堆叠
- 减少分支：少写 `if/else` 链，优先提前返回、查表映射，或将分支差异下沉到独立函数
- 公共复用：底层通用逻辑抽到公共模块，重复即抽取，上层只做编排
- 箭头函数：统一 `const fn = () => {}`，不用 `function`（生成器除外）；能用 `.bind` 绑定参数就不额外包一层
- 声明合并：连续的 `const`（含 `export const`）合并为一条逗号分隔语句，常量和函数都是值，一并合并

  ```js
  export const LIMIT = 10,
    lineTrim = (text) => text.trim(),
    urlJoin = (base, path) => base + "/" + path;
  ```

- 异步：统一 `async/await`，禁用 `.then()` 链
- 异常：不盲目添加 `try/catch`，由人工按需维护
- 标识与状态：状态、配置键、错误码等统一用数字常量，禁止用字符串
- 字符串：拼接用 `+`
- 循环与数组：数组操作优先 `map`、`forEach`、`filter`、`find`；`for` 需要序号时用 `++i`，不用 `i++`

## 3. 接口与数据：禁用对象

- 新代码的接口（参数、返回值、跨模块数据）禁用对象，多值或配置一律用数组；既有接口的例外见 3.3
- 内部拿到外部对象（如 `JSON.parse` 或第三方接口返回）时优先解构，避免在循环或深层逻辑中反复点号访问

### 3.1 参数

- 必选参数按位置平铺：`fn(a, b, c)`，不写 `fn({ a, b, c })`
- 可选参数按位置平铺（`fn(a, b, c = 0)`），或在末尾追加配置数组 `[[键, 值], ...]`：键由 `export const` 导出，顺序无关、可省略、易扩展；同一个函数只用一种写法，参数再多也沿用配置数组，影响可读性时拆函数

  ```js
  export const PING_TIMEOUT = 1,
    PING_RETRY = 2,
    ping = async (url_li, opt_li = []) => {
      // ...
    };
  ```

### 3.2 返回值

- 单值直接返回标量，无值不返回
- 多值返回数组 `[值1, 值2, ...]`，并用 `export const` 导出下标常量（从 `0` 起）；调用方可按位置解构，只取单个字段时用下标常量访问，避免硬编码位置

  ```js
  export const LIST_LEN = 0,
    LIST_HEAD = 1,
    listScan = (item_li) => [item_li.length, item_li[0]];
  // 解构：const [len, head] = listScan(item_li)
  // 单取：listScan(item_li)[LIST_HEAD]
  ```

- 需返回错误时采用 `[状态码, 数据...]`：`0` 表示成功，后续元素只传错误相关数据，禁止放错误描述字符串

### 3.3 既有接口

- 上面的写法约束新代码。既有的已发布接口按原形态保留，不为了统一风格做纯机械改动（无行为收益、回归风险为正）；新写的接口不沿用旧形态

## 4. 命名规范

- 极简语义：用简短明确的词（如 `rm` 代替 `remove`/`delete`），禁止无意义单字母（循环下标等惯例除外）和过度缩写
- 词序与前缀：文件名与函数名采用名词在前、动词在后（如 `userSet.js`、`userSet`，不写 `setUser`）；去掉无意义的 `get`/`do` 前缀（如 `cookieByHeader`，不写 `getCookie`）
- 命名风格：
  - 变量：`snake_case`（如 `user_auth_token`）；禁用英文复数，如果是列表，统一加 `_li` 后缀（如 `user_li`、`cmd_li`）
  - 函数与回调参数：`camelCase`（如 `readmeSync`、`onChange`）
  - 模块级/全局常量：`UPPER_SNAKE_CASE`（如 `DEFAULT_TIMEOUT`）

## 5. 模块化

- 导入：按需导入，禁用 `import * as x` 和整包导入庞大对象；`import` 路径保持字面量，便于打包器静态分析
- 禁止聚合导出（barrel）：入口文件只保留可执行逻辑，不得用 `export { ... } from` 或 `export *` 转发，调用方直接导入具体文件
- 导出：
  - 单一功能文件用 `export default`
  - 多项导出禁用单一大对象，按函数与常量逐个导出：可变全局状态（如语言、用户信息）用 `export let`，其余用 `export const`
