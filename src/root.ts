import { fileURLToPath } from "url";

/**
 * The repo root, from src/ or build/ alike: the one place it is resolved, so a
 * module can move between folders without its paths breaking. db/client
 * re-exports it; the exercise runners use it as mise's working directory.
 */
export const ROOT = fileURLToPath(new URL("../", import.meta.url));
