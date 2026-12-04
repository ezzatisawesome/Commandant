// The Next.js default (what create-next-app writes). `npm run lint` had no
// config and no ESLint to run: the script came with the scaffold, and neither
// eslint nor eslint-config-next was ever a dependency.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const eslintConfig = [
	{ ignores: [".next/**", ".next-prod/**", "public/cesium/**", "next-env.d.ts"] },
	...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default eslintConfig;
