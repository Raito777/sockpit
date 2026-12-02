// ESLint for the page: Vue's official rules (essential + strongly recommended + recommended),
// TypeScript, and accessibility of templates.
import pluginVue from "eslint-plugin-vue";
import vueA11y from "eslint-plugin-vuejs-accessibility";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // src/components: screens from before the design system, replaced by src/features (refonte, step 3).
  { ignores: ["dist/**", "node_modules/**", "src/components/**"] },
  ...tseslint.configs.recommended,
  ...pluginVue.configs["flat/recommended"],
  ...vueA11y.configs["flat/recommended"],
  {
    files: ["**/*.vue"],
    languageOptions: { parserOptions: { parser: tseslint.parser, extraFileExtensions: [".vue"], sourceType: "module" } },
  },
  {
    files: ["**/*.{ts,vue}"],
    rules: {
      // Formatting is left to the code as written (no Prettier in this repo).
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/multiline-html-element-content-newline": "off",
      "vue/html-self-closing": ["warn", { html: { void: "always", normal: "always", component: "always" } }],
      "vue/html-indent": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/first-attribute-linebreak": "off",
      // Best practices beyond the presets.
      "vue/no-v-html": "error",
      "vue/component-api-style": ["error", ["script-setup"]],
      "vue/block-lang": ["error", { script: { lang: "ts" } }],
      "vue/define-macros-order": ["warn", { order: ["defineModel", "defineProps", "defineEmits", "defineSlots"] }],
      "vue/require-typed-ref": "error",
      "vue/no-unused-refs": "error",
      "vue/no-useless-v-bind": "error",
      "vue/prefer-true-attribute-shorthand": "warn",
      "vue/no-required-prop-with-default": "error",
      // Optional TypeScript props are undefined when absent: no default needed.
      "vue/require-default-prop": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Labels are tied with for/id (useId); the plugin can't follow dynamic ids.
      "vuejs-accessibility/label-has-for": "off",
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
