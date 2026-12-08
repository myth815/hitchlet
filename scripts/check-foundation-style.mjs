import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const alignedPackages = [
  "packages/access/",
  "packages/audit/",
  "packages/environment-lifecycle/",
  "packages/execution-engine/",
  "packages/identity/",
  "packages/images/",
  "packages/inventory/",
  "packages/maintenance/",
  "packages/leases/",
  "packages/tickets/src/fulfillment/",
  "packages/tickets/src/lifecycle/",
  "packages/tickets/test/admission/",
  "packages/tickets/test/lifecycle/",
  "packages/resources/",
  "packages/scheduling/",
  "packages/tickets/src/contract/",
  "packages/tickets/src/policy/",
  "packages/tickets/test/policy/",
  "packages/tooling/",
];
const roots = [
  "apps/backend/src",
  "apps/backend/test",
  "packages/environments/src",
  "packages/environments/test",
  "packages/tickets/src/admission",
  "packages/sqlite/src",
  "packages/sqlite/test",
  ...alignedPackages,
];
const alignedFiles = new Set([
  "apps/backend/src/entrypoints/http/public-cloud-routes.ts",
  "packages/sqlite/src/inventory/public-cloud-account-store.ts",
  "packages/sqlite/src/tooling/tool-activation-store.ts",
  "packages/environments/src/environment.ts",
  "packages/environments/src/virtual-machine.ts",
  "packages/environments/src/provision-contract.ts",
  "packages/environments/test/lifecycle.test.ts",
  "packages/tickets/src/admission/matching.ts",
  "packages/tickets/src/admission/placed-platform-ticket.ts",
  "packages/tickets/src/admission/scheduler.ts",
]);
// These existing power implementations keep their Prettier formatting after their move.
const prettierAlignedFiles = new Set([
  "packages/maintenance/src/power/power-execution-policy.ts",
  "packages/maintenance/src/power/power-policy.ts",
]);
const excludedDirectories = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
]);
const declarations = new Set([
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.EnumMember,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.CallSignature,
  ts.SyntaxKind.ConstructSignature,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);
const semicolonDeclarations = new Set([
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.DebuggerStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.CallSignature,
  ts.SyntaxKind.ConstructSignature,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ImportEqualsDeclaration,
]);
const blockKinds = new Set([
  ts.SyntaxKind.Block,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ModuleBlock,
  ts.SyntaxKind.CaseBlock,
  ts.SyntaxKind.ClassStaticBlockDeclaration,
]);
const classVisibility = new Set([
  ts.SyntaxKind.PublicKeyword,
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
]);
const typedContainers = new Set([
  "Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
]);
const newline = /\r\n|[\n\r\u2028\u2029]/u;

/** Collect the Foundation-aligned TypeScript modules and their focused tests. */
async function collectFiles(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name)) {
      await collectFiles(path, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      const localPath = relative(workspace, path).split(sep).join("/");
      if (prettierAlignedFiles.has(localPath)) continue;
      if (
        /^foundation-.*\.ts$/u.test(entry.name) ||
        alignedFiles.has(localPath) ||
        alignedPackages.some((directory) => localPath.startsWith(directory))
      ) {
        files.push(path);
      }
    }
  }
}

/** Return whether a callable is documented as producing no value. */
function hasNoReturnValue(callable, returnType) {
  const resultType =
    returnType &&
    ts.isTypeReferenceNode(returnType) &&
    ts.isIdentifier(returnType.typeName) &&
    returnType.typeName.text === "Promise"
      ? returnType.typeArguments?.[0]
      : returnType;
  return (
    ts.isConstructorDeclaration(callable) ||
    ts.isSetAccessorDeclaration(callable) ||
    resultType?.kind === ts.SyntaxKind.VoidKeyword ||
    resultType?.kind === ts.SyntaxKind.NeverKeyword
  );
}

/** Check a documented declaration against the signature that TypeScript parsed. */
function checkDocumentation(
  node,
  callable,
  report,
  returnType = callable?.type,
) {
  const doc = node.jsDoc?.at(-1);
  if (!doc) {
    report(node, "jsdoc", "缺少 JSDoc");
    return;
  }

  const tags = doc.tags ?? [];
  const hasDescription =
    Boolean(ts.getTextOfJSDocComment(doc.comment)?.trim()) ||
    tags.some(
      (tag) =>
        (tag.tagName.text === "description" ||
          tag.tagName.text === "summary") &&
        Boolean(ts.getTextOfJSDocComment(tag.comment)?.trim()),
    );
  if (!hasDescription) {
    report(node, "jsdoc-description", "JSDoc 正文须说明用途");
  }
  if (!callable) {
    return;
  }

  const parameters = tags
    .filter(ts.isJSDocParameterTag)
    .map((tag) => tag.name.getText());
  const documented = parameters.filter((name) => !name.includes("."));
  const unknownParent = parameters.some(
    (name) => name.includes(".") && !documented.includes(name.split(".")[0]),
  );
  if (
    unknownParent ||
    new Set(parameters).size !== parameters.length ||
    documented.length !== callable.parameters.length ||
    callable.parameters.some(
      (parameter, index) =>
        ts.isIdentifier(parameter.name) &&
        parameter.name.text !== documented[index],
    )
  ) {
    report(node, "jsdoc-param", "JSDoc @param 须与实际参数及顺序对应");
  }

  const returns = tags.filter(ts.isJSDocReturnTag).length;
  const yields = tags.filter((tag) => tag.tagName.text === "yields").length;
  const noResult = hasNoReturnValue(callable, returnType);
  const isGenerator = callable.asteriskToken !== undefined;
  const isAssertion =
    returnType !== undefined &&
    ts.isTypePredicateNode(returnType) &&
    returnType.assertsModifier !== undefined;
  if (isGenerator) {
    if (returns !== 0 || yields !== 1) {
      report(
        node,
        "jsdoc-result",
        "生成器须使用一个 @yields，且不得使用 @returns",
      );
    }
  } else if (
    returns > 1 ||
    yields > 0 ||
    ((returnType || noResult) && returns !== (noResult || isAssertion ? 0 : 1))
  ) {
    report(node, "jsdoc-result", "JSDoc @returns 须与返回值对应");
  }
  if (!newline.test(doc.getText())) {
    report(node, "jsdoc-lines", "函数及可调用签名的 JSDoc 须使用多行格式");
  }
}

/** Check semicolons, Allman braces and braced control-flow blocks. */
function checkLayout(node, source, lines, report) {
  const signature =
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    !node.body;
  if (
    (semicolonDeclarations.has(node.kind) || signature) &&
    node.getLastToken(source)?.kind !== ts.SyntaxKind.SemicolonToken
  ) {
    report(node, "semicolon", "语句和签名末尾须有分号");
  }
  if (blockKinds.has(node.kind)) {
    const open = node
      .getChildren(source)
      .find((child) => child.kind === ts.SyntaxKind.OpenBraceToken);
    if (open) {
      const position = source.getLineAndCharacterOfPosition(
        open.getStart(source),
      );
      if (lines[position.line].slice(0, position.character).trim()) {
        report(open, "allman", "块的左大括号须独占一行");
      }
    }
  }
  if (
    (ts.isIfStatement(node) &&
      (!ts.isBlock(node.thenStatement) ||
        (node.elseStatement &&
          !ts.isBlock(node.elseStatement) &&
          !ts.isIfStatement(node.elseStatement)))) ||
    (ts.isIterationStatement(node, false) && !ts.isBlock(node.statement))
  ) {
    report(node, "control-block", "控制流分支须使用大括号");
  }
}

/** Check explicit TypeScript types and class visibility. */
function checkTypes(node, inTest, report) {
  const inlineTestCallback =
    inTest &&
    (ts.isArrowFunction(node.parent) || ts.isFunctionExpression(node.parent)) &&
    ts.isCallExpression(node.parent.parent);
  if (
    (ts.isVariableDeclaration(node) &&
      !node.type &&
      ts.isVariableDeclarationList(node.parent) &&
      !ts.isForOfStatement(node.parent.parent) &&
      !ts.isForInStatement(node.parent.parent)) ||
    ((ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node) ||
      (ts.isParameter(node) && !inlineTestCallback)) &&
      !node.type)
  ) {
    report(node, "explicit-type", "字段、参数和普通局部变量须显式标注类型");
  }

  const callable =
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isCallSignatureDeclaration(node) ||
    ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      ts.isVariableDeclaration(node.parent) &&
      !node.parent.type);
  if (callable && !node.type) {
    report(node, "return-type", "函数和可调用签名须显式标注返回类型");
  }

  if (ts.isPrivateIdentifier(node)) {
    report(node, "visibility", "类成员须使用 TypeScript private 或 protected");
  } else if (
    (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent)) &&
    declarations.has(node.kind) &&
    !ts
      .getModifiers(node)
      ?.some((modifier) => classVisibility.has(modifier.kind))
  ) {
    report(node, "visibility", "类成员须显式写 public、protected 或 private");
  }
  if (
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    typedContainers.has(node.expression.text) &&
    !node.typeArguments
  ) {
    report(node, "container-type", "泛型容器须显式标注类型参数");
  }
}

/** Parse and check one file without executing its code. */
async function checkFile(path, diagnostics) {
  const localPath = relative(workspace, path).replaceAll("\\", "/");
  const text = await readFile(path, "utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lines = text.split(newline);
  const inTest = /\/test\//u.test(`/${localPath}`);

  /** Record a finding with its repository-relative location. */
  function report(node, rule, message) {
    const position = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    );
    diagnostics.push({
      path: localPath,
      line: position.line + 1,
      column: position.character + 1,
      rule,
      message,
    });
  }

  /** Visit parsed nodes once and apply the supported style checks. */
  function visit(node) {
    checkLayout(node, source, lines, report);
    checkTypes(node, inTest, report);
    if (declarations.has(node.kind)) {
      const callable = node.parameters
        ? node
        : node.type && ts.isFunctionTypeNode(node.type)
          ? node.type
          : undefined;
      checkDocumentation(node, callable, report);
    }
    if (
      !inTest &&
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      ts.isCallExpression(node.parent) &&
      node.parent.arguments.includes(node) &&
      ts.isBlock(node.body)
    ) {
      report(node, "named-callback", "将含逻辑的回调提取为具名函数或方法");
    }
    ts.forEachChild(node, visit);
  }

  for (const diagnostic of source.parseDiagnostics) {
    const position = source.getLineAndCharacterOfPosition(
      diagnostic.start ?? 0,
    );
    diagnostics.push({
      path: localPath,
      line: position.line + 1,
      column: position.character + 1,
      rule: "syntax",
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
    });
  }
  ts.forEachChild(source, visit);
}

const files = [];
for (const root of roots) {
  await collectFiles(join(workspace, root), files);
}
if (files.length === 0) {
  throw new Error(
    "No Foundation-aligned TypeScript modules or tests were found.",
  );
}

const diagnostics = [];
for (const file of files.sort()) {
  await checkFile(file, diagnostics);
}
for (const diagnostic of diagnostics) {
  console.log(
    `${diagnostic.path}:${diagnostic.line}:${diagnostic.column} [${diagnostic.rule}] ${diagnostic.message}`,
  );
}
console.log(
  `Foundation style checked ${files.length} files: ${diagnostics.length} findings.`,
);
if (diagnostics.length > 0) {
  process.exitCode = 1;
}
