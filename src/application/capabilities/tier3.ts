/**
 * Tier 3 capabilities (`room`, `sample`, `mcp`; `dictation` is chrome-only) assembled from the ports a
 * deployment wired. A capability whose port is absent has no module, so the service never lists it and
 * `claude.use` resolves null for it: the contract's own absence behaviour, with no flag to forget.
 */

import type { Deps } from '../artifacts.ts';
import { createMcpModule } from './mcp.ts';
import { createRoomModule } from './room.ts';
import { createSampleModule, type SampleModuleOptions } from './sample.ts';
import type { CapabilityModule } from './types.ts';

export interface Tier3Options {
  readonly sample?: SampleModuleOptions;
}

export function createTier3Modules(deps: Deps, options: Tier3Options = {}): CapabilityModule[] {
  const caps = deps.caps;
  const modules: CapabilityModule[] = [];
  if (caps?.rooms) modules.push(createRoomModule(caps.rooms));
  if (caps?.sampler) modules.push(createSampleModule(caps.sampler, options.sample));
  if (caps?.tools) modules.push(createMcpModule(caps.tools));
  return modules;
}
