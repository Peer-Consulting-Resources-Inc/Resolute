// The service's runtime config, built once at import from the environment by
// the pure rules in configRules.js (which the notify job reuses without needing
// this service's Firebase or storage settings).
export * from './configRules.js'
import { loadConfig } from './configRules.js'

export const config = loadConfig(process.env)
