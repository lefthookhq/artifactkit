/**
 * `assets`: store and serve an artifact's files (ADR 0007, Tier 2).
 *
 *   upload { type?, data: base64 } -> { id, url, sizeBytes, contentType }
 *   list                           -> { assets: [{ id, url, contentType, sizeBytes, createdAt }], usage }
 *   delete { ref }                 -> { deleted }
 *   read   { ref }                 -> { data: base64, contentType, sizeBytes }     (kit extension)
 *
 * Writer-only: the service refuses anyone below `admin` before this runs, and each op re-asserts it,
 * because a rule that lives in one place is a rule one refactor away from not holding.
 *
 * Bytes cross the JSON capability route as base64 (see `domain/assets/base64.ts`): 20 MiB becomes about
 * 27 MiB on the wire, checked for length BEFORE decoding. The page hands the chrome an ArrayBuffer by
 * structured clone; only the chrome-to-host hop is base64.
 *
 * `read` is not in Claude's contract. Under `connect-src 'none'` a page cannot `fetch()` its own CSV
 * from the asset url (Claude's runtime relaxes that; this kit does not), so a writer's page asks the
 * chrome for the bytes instead. It is an addition, never a replacement: nothing in the contract is
 * removed or changed by it.
 */

import { MAX_ASSET_BYTES, assetError, resolveUploadType } from '../../domain/assets/assets.ts';
import { decodeBase64, encodeBase64, encodedLength } from '../../domain/assets/base64.ts';
import { forbidden, invalid } from '../../domain/errors.ts';
import { atLeast } from '../../domain/level/level.ts';
import { createAssetService, type AssetService, type AssetServiceOptions } from '../assets.ts';
import type { Deps } from '../artifacts.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

export type AssetsModuleOptions = AssetServiceOptions;

export function createAssetsModule(options: AssetsModuleOptions = {}): CapabilityModule {
  // One service per deps object: the service is cheap but its options (budgets, limiter) belong to the module.
  const services = new WeakMap<Deps, AssetService>();
  const serviceFor = (deps: Deps): AssetService => {
    let service = services.get(deps);
    if (!service) {
      service = createAssetService(deps, options);
      services.set(deps, service);
    }
    return service;
  };

  return {
    name: 'assets',
    async call(ctx: CapabilityContext, op, args) {
      if (!ctx.principal || !atLeast(ctx.level, 'admin')) throw forbidden('Capability not available');
      const service = serviceFor(ctx.deps);
      const by = ctx.principal.id;
      switch (op) {
        case 'upload': {
          const rule = resolveUploadType(args.type, undefined);
          if (typeof args.data !== 'string') throw assetError('invalid_request', 'upload needs the file bytes as base64 in "data"');
          // Reject on the string's length before allocating: a 2 GB base64 string must not become a 1.5 GB buffer.
          if (args.data.length > encodedLength(Math.min(rule.maxBytes, MAX_ASSET_BYTES)) + 4) {
            throw assetError('too_large', `${rule.type} files are capped at ${Math.floor(rule.maxBytes / (1024 * 1024))} MiB`, { maxBytes: rule.maxBytes });
          }
          const bytes = decodeBase64(args.data, rule.maxBytes);
          if (!bytes) throw assetError('invalid_request', 'upload "data" is not valid base64, or decodes to more than the type allows');
          const stored = await service.upload(ctx.artifactId, by, { type: rule.type, bytes });
          return { id: stored.id, url: stored.url, sizeBytes: stored.sizeBytes, contentType: stored.contentType };
        }
        case 'list':
          return service.list(ctx.artifactId);
        case 'delete':
          return service.delete(ctx.artifactId, by, args.ref);
        case 'read': {
          const { asset, bytes } = await service.read(ctx.artifactId, args.ref);
          return { data: encodeBase64(bytes), contentType: asset.contentType, sizeBytes: asset.sizeBytes };
        }
        default:
          throw invalid(`assets has no operation "${op}"`);
      }
    },
  };
}
