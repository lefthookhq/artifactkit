import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sampleDeck, sampleNotes } from './deck.ts';
import { renderAudience, renderPresenterData } from './render.ts';

const root = resolve('.presentation-output');
await mkdir(`${root}/public`, { recursive: true });
await mkdir(`${root}/private`, { recursive: true, mode: 0o700 });
await writeFile(`${root}/public/index.html`, renderAudience(sampleDeck));
await writeFile(`${root}/private/presenter-notes.json`, renderPresenterData(sampleDeck, sampleNotes), { mode: 0o600 });
console.log(`Audience artifact: ${root}/public/index.html\nPresenter data (do not publish): ${root}/private/presenter-notes.json`);
