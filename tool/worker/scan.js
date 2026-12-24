import {
  createProgram,
  createSourceFile,
  forEachChild,
  flattenDiagnosticMessageText,
  isArrowFunction,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isExportAssignment,
  isExportDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isImportDeclaration,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isShorthandPropertyAssignment,
  isStringLiteralLike,
  isArrayLiteralExpression,
  isObjectLiteralExpression,
  isTemplateExpression,
  isVariableDeclaration,
  ModuleDetectionKind,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  SymbolFlags,
  SyntaxKind
} from 'typescript'
import sqlUnused from './sql.js'

// Only resolve files from this worker's snapshot. Never load its secrets or execute JS.
const programFor = (files) =>
    createProgram(
      [...files.keys()].filter((path) => path.endsWith('.js')),
      {
        moduleDetection: ModuleDetectionKind.Force,
        allowJs: true,
        noLib: true,
        types: [],
        module: ModuleKind.ESNext,
        moduleResolution: ModuleResolutionKind.Bundler,
        target: ScriptTarget.Latest
      },
      {
        getCurrentDirectory: () => '',
        getCanonicalFileName: (path) => path,
        getDefaultLibFileName: () => '',
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        fileExists: (path) => files.has(path),
        readFile: (path) => files.get(path),
        getSourceFile: (path, target) =>
          files.has(path)
            ? createSourceFile(path, files.get(path), target, true)
            : undefined
      }
    ),
  // Resolve the fields requested by (await import(...)).f and const { f } = await import(...).
  requested = (node) => {
    while (
      node.parent.kind === SyntaxKind.AwaitExpression ||
      node.parent.kind === SyntaxKind.ParenthesizedExpression
    )
      node = node.parent
    const parent = node.parent
    if (isPropertyAccessExpression(parent)) return [parent.name.text]
    if (
      isVariableDeclaration(parent) &&
      isObjectBindingPattern(parent.name) &&
      !parent.name.elements.some((item) => item.dotDotDotToken)
    ) {
      return parent.name.elements.map(
        (item) => (item.propertyName ?? item.name).text
      )
    }
  },
  fn = (node) => node && (isArrowFunction(node) || isFunctionExpression(node)),
  literal = (node) => {
    if (isStringLiteralLike(node)) return node.text
    if (isTemplateExpression(node))
      return (
        node.head.text +
        node.templateSpans.map((span) => ' ? ' + span.literal.text).join('')
      )
    if (
      isBinaryExpression(node) &&
      node.operatorToken.kind === SyntaxKind.PlusToken
    ) {
      const left = literal(node.left),
        right = literal(node.right)
      if (left != null && right != null) return left + right
    }
  }

export default (worker, snapshot) => {
  const prefix = worker + '/',
    files = new Map(
      [...snapshot].filter(
        ([path]) =>
          path.startsWith(prefix) &&
          !/(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\.(?:js|sql)$/.test(
            path.slice(prefix.length)
          )
      )
    ),
    program = programFor(files),
    checker = program.getTypeChecker(),
    edges = new Map(),
    declarations = new Map(),
    queries = new Map(),
    roots = new Set(),
    link = (owner, target) => {
      if (!target) return
      if (!edges.has(owner)) edges.set(owner, new Set())
      edges.get(owner).add(target)
    },
    refer = (owner, symbol) => {
      if (!symbol) return
      if (symbol.flags & SymbolFlags.Alias)
        symbol = checker.getAliasedSymbol(symbol)
      link(owner, symbol.valueDeclaration ?? symbol.declarations?.[0])
    },
    load = (owner, symbol, names) => {
      if (!symbol) return
      link(owner, symbol.valueDeclaration)
      for (const item of checker.getExportsOfModule(symbol))
        if (!names || names.includes(item.name)) refer(owner, item)
    },
    walk = (node, owner, file) => {
      if (isImportDeclaration(node) || isExportDeclaration(node)) {
        if (node.moduleSpecifier)
          refer(owner, checker.getSymbolAtLocation(node.moduleSpecifier))
        return
      }
      if (
        isFunctionDeclaration(node) ||
        (isVariableDeclaration(node) &&
          isIdentifier(node.name) &&
          fn(node.initializer)) ||
        (isExportAssignment(node) && fn(node.expression))
      ) {
        owner = node
        declarations.set(node, [
          file.fileName,
          file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
          node.name?.text ?? 'default'
        ])
      }
      // An unused constant holding a query or a callback is not a call site.
      if (
        isVariableDeclaration(node) &&
        isIdentifier(node.name) &&
        node.initializer &&
        (isIdentifier(node.initializer) ||
          isObjectLiteralExpression(node.initializer) ||
          isArrayLiteralExpression(node.initializer) ||
          literal(node.initializer) != null)
      )
        owner = node
      if (isIdentifier(node)) {
        if (
          (isVariableDeclaration(node.parent) ||
            isBindingElement(node.parent)) &&
          node.parent.name === node
        )
          return
        refer(
          owner,
          isShorthandPropertyAssignment(node.parent)
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : checker.getSymbolAtLocation(node)
        )
      }
      if (
        isCallExpression(node) &&
        node.expression.kind === SyntaxKind.ImportKeyword
      ) {
        load(
          owner,
          checker.getSymbolAtLocation(node.arguments[0]),
          requested(node)
        )
      }
      if (
        isStringLiteralLike(node) ||
        isTemplateExpression(node) ||
        isBinaryExpression(node)
      ) {
        const text = literal(node)
        if (
          text &&
          /\b(?:select|insert|update|delete|with|call|values|do)\b/i.test(text)
        ) {
          if (!queries.has(owner)) queries.set(owner, [])
          queries.get(owner).push(text)
        }
      }
      forEachChild(node, (child) => walk(child, owner, file))
    }

  for (const file of program.getSourceFiles()) {
    const path = file.fileName
    if (file.parseDiagnostics.length)
      throw Error(
        path +
          ' ' +
          flattenDiagnosticMessageText(
            file.parseDiagnostics[0].messageText,
            ' '
          )
      )
    if (path === worker + '/src/index.js' || path === worker + '/wrangler.js') {
      roots.add(file)
      load(file, checker.getSymbolAtLocation(file), [
        'default',
        'fetch',
        'scheduled',
        'queue',
        'email',
        'tail',
        'trace'
      ])
    }
    walk(file, file, file)
  }
  // Traversal starts at executable entries, so a cycle cannot keep itself alive.
  const sql_li = [],
    unused = []
  for (const node of roots) {
    for (const dep of edges.get(node) ?? []) roots.add(dep)
    sql_li.push(...(queries.get(node) ?? []))
  }
  for (const [node, info] of declarations)
    if (!roots.has(node)) unused.push(info)
  return [...unused, ...sqlUnused(files, sql_li)]
}
