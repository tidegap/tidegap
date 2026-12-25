/**
 * The entry of `tidegap update`: its own bundle, so the update code stays
 * out of the program's start-up (`tidegap --version`, the tick, the hooks).
 */

export { updateAction, type UpdateCommandOptions } from "../commands/update.js";
