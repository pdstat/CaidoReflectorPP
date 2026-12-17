import { AST_NODE_TYPES, ESLintUtils, type TSESTree } from "@typescript-eslint/utils";
import typescript from "typescript";

const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);
const STRING_METHODS = new Set(["includes", "startsWith", "endsWith"]);
const COLLECTION_METHODS = new Set(["includes", "has"]);

const createRule = ESLintUtils.RuleCreator(
  (name) => `https://github.com/pdstat/CaidoReflectorPP/blob/main/eslint-rules/${name}.ts`,
);

function isStringLiteral(node: TSESTree.Node): boolean {
  if (node.type === AST_NODE_TYPES.Literal) {
    return typeof node.value === "string";
  }
  return node.type === AST_NODE_TYPES.TemplateLiteral && node.expressions.length === 0;
}

function isNullish(type: typescript.Type): boolean {
  return (
    (type.flags &
      (typescript.TypeFlags.Null | typescript.TypeFlags.Undefined | typescript.TypeFlags.Void)) !==
    0
  );
}

/**
 * Whether the compiler already checks a string literal compared against this type: every
 * non-nullish member of the type is a string literal.
 */
function isStringLiteralUnion(type: typescript.Type): boolean {
  const members = type.isUnion() ? type.types : [type];
  const literals = members.filter((member) => !isNullish(member));
  return literals.length > 0 && literals.every((member) => member.isStringLiteral());
}

/** The element type of an array, tuple, set or map key, or undefined for any other type. */
function collectionElementType(
  checker: typescript.TypeChecker,
  type: typescript.Type,
): typescript.Type | undefined {
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    return checker.getIndexTypeOfType(type, typescript.IndexKind.Number);
  }
  const symbolName = type.getSymbol()?.getName();
  const isKeyed = ["Set", "ReadonlySet", "Map", "ReadonlyMap"].includes(symbolName ?? "");
  if (!isKeyed) {
    return undefined;
  }
  return checker.getTypeArguments(type as typescript.TypeReference)[0];
}

function isStringLike(type: typescript.Type): boolean {
  const members = type.isUnion() ? type.types : [type];
  return members.every((member) => (member.flags & typescript.TypeFlags.StringLike) !== 0);
}

export const noLiteralComparison = createRule({
  name: "no-literal-comparison",
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow comparing against a string literal unless the other side is a string literal " +
        "union type (docs/adr/0007-no-magic-numbers-or-strings.md)",
    },
    messages: {
      literalComparison:
        "Compare against a named constant, or give the other operand a string literal union " +
        "type so the compiler checks this literal.",
    },
    schema: [],
    defaultOptions: [],
  },
  create(context) {
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();

    function typeOf(node: TSESTree.Node): typescript.Type {
      return services.getTypeAtLocation(node);
    }

    function reportUnlessChecked(
      literal: TSESTree.Node,
      otherType: typescript.Type | undefined,
    ): void {
      if (otherType !== undefined && isStringLiteralUnion(otherType)) {
        return;
      }
      context.report({ node: literal, messageId: "literalComparison" });
    }

    function receiverElementType(
      method: string,
      receiver: TSESTree.Expression,
    ): typescript.Type | null {
      const receiverType = typeOf(receiver);
      if (STRING_METHODS.has(method) && isStringLike(receiverType)) {
        return receiverType;
      }
      if (!COLLECTION_METHODS.has(method)) {
        return null;
      }
      return collectionElementType(checker, receiverType) ?? null;
    }

    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) {
          return;
        }
        if (isStringLiteral(node.right) && !isStringLiteral(node.left)) {
          reportUnlessChecked(node.right, typeOf(node.left));
        } else if (isStringLiteral(node.left) && !isStringLiteral(node.right)) {
          reportUnlessChecked(node.left, typeOf(node.right));
        }
      },
      SwitchCase(node) {
        if (node.test === null || !isStringLiteral(node.test)) {
          return;
        }
        const discriminant = node.parent.discriminant;
        reportUnlessChecked(node.test, typeOf(discriminant));
      },
      CallExpression(node) {
        const callee = node.callee;
        const [argument] = node.arguments;
        if (
          callee.type !== AST_NODE_TYPES.MemberExpression ||
          callee.computed ||
          callee.property.type !== AST_NODE_TYPES.Identifier ||
          argument === undefined ||
          !isStringLiteral(argument)
        ) {
          return;
        }
        const elementType = receiverElementType(callee.property.name, callee.object);
        if (elementType === null) {
          return;
        }
        reportUnlessChecked(argument, elementType);
      },
    };
  },
});
