/**
 * `room` on the server: the rules in front of a `RoomHub` (ADR 0007 §7).
 *
 * The hub keeps state and moves messages; this module decides who may do what, because that must hold
 * whichever hub is wired:
 *  - a document (peer) belongs to ONE principal, checked on every call, so a leaked peer label is
 *    worthless to anyone else;
 *  - sending on a topic needs the topic's level (admin unless the declaration opens it to interact,
 *    never below interact), judged against the viewer's CURRENT level on every call, so a demoted
 *    editor stops sending at once;
 *  - payloads are validated here, whatever the page promised;
 *  - `by` (the durable id other pages may see) is the principal's id only when the artifact declared
 *    `user`; otherwise it is null and pages get peers and `guest`, no ids.
 * Everything else the contract says about the room (named rooms, presence clearing on leave, nothing
 * persisted) is the hub's.
 */

import { invalid } from '../../domain/errors.ts';
import { atLeast } from '../../domain/level/level.ts';
import { ROOM_LIMITS, topicLevel, validateJson, validatePeer, validatePresence, validateRoomName, validateTopic } from '../../domain/room/room.ts';
import { DomainError } from '../../domain/errors.ts';
import type { RoomHub } from '../../ports/index.ts';
import { fail } from './failure.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

const MAX_WAIT_MS = 25_000;

const roomOf = (args: Record<string, unknown>): string => {
  const room = args.room ?? '';
  if (room === '') return '';
  return validateRoomName(room);
};

export function createRoomModule(hub: RoomHub): CapabilityModule {
  const mine = async (ctx: CapabilityContext, args: Record<string, unknown>): Promise<string> => {
    const principal = ctx.principal;
    if (!principal) throw fail('not_granted', 'The room is for signed-in viewers');
    const peer = validatePeer(args.peer);
    if ((await hub.ownerOf(ctx.artifactId, peer)) !== principal.id) {
      throw new DomainError('not_found', 'This peer is not connected; connect again', { peer });
    }
    return peer;
  };

  return {
    name: 'room',

    async call(ctx, op, args) {
      const principal = ctx.principal;
      if (!principal) throw fail('not_granted', 'The room is for signed-in viewers');

      switch (op) {
        case 'connect': {
          const peer = validatePeer(args.peer);
          try {
            await hub.connect(ctx.artifactId, { peer, owner: principal.id, by: ctx.declared.user === undefined ? null : principal.id, guest: principal.guest, kind: 'viewer' });
          } catch (error) {
            if (error instanceof DomainError && error.code === 'resource_exhausted') throw fail('limit_reached', error.message);
            throw error;
          }
          return { peer, limits: { emitBytes: ROOM_LIMITS.emitBytes, presenceBytes: ROOM_LIMITS.presenceBytes, roomsPerPeer: ROOM_LIMITS.roomsPerPeer } };
        }

        case 'disconnect': {
          const peer = validatePeer(args.peer);
          if ((await hub.ownerOf(ctx.artifactId, peer)) === principal.id) await hub.disconnect(ctx.artifactId, peer);
          return null;
        }

        case 'join': {
          const peer = await mine(ctx, args);
          const room = validateRoomName(args.room);
          try {
            await hub.join(ctx.artifactId, peer, room);
          } catch (error) {
            if (error instanceof DomainError && error.code === 'resource_exhausted') throw fail('limit_reached', error.message);
            throw error;
          }
          return null;
        }

        case 'leave': {
          const peer = await mine(ctx, args);
          await hub.leave(ctx.artifactId, peer, validateRoomName(args.room));
          return null;
        }

        case 'emit': {
          const peer = await mine(ctx, args);
          const topic = validateTopic(args.topic);
          const room = roomOf(args);
          // The level is judged now, on this call, never remembered from connect.
          if (!atLeast(ctx.level, topicLevel(ctx.config, topic))) {
            throw fail('not_permitted', `This viewer may not send on "${topic}" (open it to "interact" in the declaration, or gate the control on user.canEdit())`);
          }
          const data = args.data === undefined ? undefined : validateJson(args.data, ROOM_LIMITS.emitBytes, 'emit data');
          return { delivered: await hub.emit(ctx.artifactId, peer, room, topic, data) };
        }

        case 'presence': {
          const peer = await mine(ctx, args);
          const fields = validatePresence(args.fields);
          return { accepted: await hub.setPresence(ctx.artifactId, peer, roomOf(args), fields) };
        }

        case 'poll': {
          const peer = await mine(ctx, args);
          const after = typeof args.after === 'number' && Number.isInteger(args.after) && args.after >= 0 ? args.after : 0;
          const waitMs = typeof args.waitMs === 'number' && args.waitMs > 0 ? Math.min(args.waitMs, MAX_WAIT_MS) : 0;
          return hub.poll(ctx.artifactId, peer, { after, waitMs });
        }

        default:
          throw invalid(`room has no operation "${op}"`);
      }
    },
  };
}
