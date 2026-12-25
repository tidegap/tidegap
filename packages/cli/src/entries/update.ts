/**
 * The entry of `tidegap update`: its own bundle, so the update code stays
 * out of the program's start-up (`tidegap --version`, the tick, the hooks)
 * and out of the page server's bundle (its Update route loads it on a click).
 */

export { pageUpdatePlan, updateAction, type UpdateCommandOptions } from "../commands/update.js";
