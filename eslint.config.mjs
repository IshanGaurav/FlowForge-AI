import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/coverage/**',
      'playwright-report/**',
      'test-results/**',
      'packages/database/prisma/migrations/**',
      'packages/database/src/generated/**',
      'apps/web/next-env.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.es2022,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'inline-type-imports',
        },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2022,
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@flowforge/database',
              message: 'Frontend code must not import server-only database packages.',
            },
            {
              name: '@flowforge/telemetry',
              message: 'Frontend code must not import server-only telemetry packages.',
            },
            {
              name: '@flowforge/engine',
              message: 'Frontend code must not import backend engine packages.',
            },
            {
              name: '@flowforge/agent',
              message: 'Frontend code must not import backend agent packages.',
            },
            {
              name: '@flowforge/connectors',
              message: 'Frontend code must not import backend connector packages.',
            },
            {
              name: 'prisma',
              message: 'Frontend code must not import Prisma.',
            },
            {
              name: '@prisma/client',
              message: 'Frontend code must not import Prisma Client.',
            },
            {
              name: 'bullmq',
              message: 'Frontend code must not import BullMQ.',
            },
            {
              name: 'ioredis',
              message: 'Frontend code must not import ioredis.',
            },
            {
              name: 'dotenv',
              message: 'Frontend code must not import dotenv.',
            },
            {
              name: 'pino',
              message: 'Frontend code must not import pino.',
            },
          ],
          patterns: [
            {
              group: ['@flowforge/database/*', '@flowforge/telemetry/*', '@prisma/*'],
              message: 'Frontend code must not import server-only infrastructure modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/**/*.ts'],
    rules: {
      // NestJS constructor injection uses runtime class references for DI tokens.
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  {
    files: ['benchmarks/**/*.js'],
    languageOptions: {
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly',
      },
    },
  },
  {
    files: ['**/*.{js,cjs,mjs}'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  prettierConfig,
);
