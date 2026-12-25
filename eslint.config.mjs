import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: [
      "node_modules/**",
      "taskboard/node_modules/**",
      "taskboard/dist/**",
      "taskboard/web/**",
      "taskboard/src-tauri/**",
      "taskboard/cloud/**",
      "taskboard/inject/**",
      ".runtime/**",
      "input/**",
      "config/**",
      "docs/**",
      "examples/**",
    ],
  },
  js.configs.recommended,
  {
    files: [
      "src/**/*.mjs",
      "scripts/**/*.mjs",
      "test/**/*.mjs",
      "taskboard/server/**/*.mjs",
      "taskboard/shared/**/*.mjs",
      "taskboard/scripts/**/*.mjs",
      "taskboard/cli/**/*.mjs",
      "taskboard/test/**/*.mjs",
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node, fetch: "readonly" },
    },
    rules: {
      "no-unused-vars": ["error", {
        args: "none",
        caughtErrors: "none",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      }],
      "no-undef": "error",
      "no-dupe-keys": "error",
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-useless-assignment": "error",
      "no-extra-boolean-cast": "error",
      // 这些规则针对的是历史有意写法（校验控制字符的正则、自定义错误类型）,
      // 打开只会产生噪音，不阻断。
      "no-control-regex": "off",
      "preserve-caught-error": "off",
      "no-useless-escape": "off",
      "no-regex-spaces": "off",
    },
  },
  {
    files: ["test/**/*.mjs", "taskboard/test/**/*.mjs"],
    rules: {
      "no-unused-vars": ["warn", {
        args: "none",
        caughtErrors: "none",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      }],
    },
  },
  {
    files: ["taskboard/integrations/deepseek-harness/index.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    files: ["taskboard/integrations/deepseek-harness/client.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser },
    },
  },
];
