import { readFileSync } from 'node:fs';
import { validateDeck, type PresentationDeck, type PresenterNotes } from './deck.ts';

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

/** Deliberately project public fields instead of serializing the authoring object. */
export function renderAudience(deck: PresentationDeck): string {
  validateDeck(deck);
  const css = readFileSync(new URL('./audience.css', import.meta.url), 'utf8');
  const script = readFileSync(new URL('./audience.js', import.meta.url), 'utf8');
  const outline = deck.slides.map((slide, i) => `<li><a href="#${slide.id}" data-go="${i}"><span>${escape(slide.section)}</span>${escape(slide.title)}</a></li>`).join('');
  const slides = deck.slides.map((slide, i) => `<section id="${slide.id}" data-slide aria-labelledby="title-${slide.id}"><h${i === 0 ? '1' : '2'} id="title-${slide.id}" tabindex="-1">${escape(slide.title)}</h${i === 0 ? '1' : '2'}><p class="summary">${escape(slide.summary)}</p><ol class="points">${slide.points.map((point, step) => `<li data-step="${step + 1}">${escape(point)}</li>`).join('')}</ol></section>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(deck.title)}</title><style>${css}</style></head><body>
<header><strong>${escape(deck.title)}</strong><div class="actions"><button id="reading" hidden>Read all slides</button><button id="fullscreen" hidden>Fullscreen</button></div></header>
<div class="layout"><nav aria-label="Slide outline"><ol>${outline}</ol></nav><div class="mobile-outline" hidden><label for="slide-select">Slide</label><select id="slide-select">${deck.slides.map((slide, i) => `<option value="${i}">${i + 1}. ${escape(slide.title)}</option>`).join('')}</select></div>
<main>${slides}</main></div>
<footer><p>Illustrative starter <span id="position"></span></p><div class="controls" hidden><span id="build-status" role="status" aria-live="polite"></span><button id="back">Back</button><button id="next">Reveal</button></div></footer><p id="notice" role="status"></p>
<script>${script}</script></body></html>`;
}

/** Only an authorized presenter host should ever deliver this file. */
export function renderPresenterData(deck: PresentationDeck, notes: PresenterNotes): string {
  validateDeck(deck, notes);
  return JSON.stringify({ schemaVersion: 1, deckId: deck.id, title: deck.title, slides: deck.slides.map(slide => ({ id: slide.id, title: slide.title, section: slide.section, targetSeconds: slide.targetSeconds, ...notes[slide.id] })) }, null, 2) + '\n';
}
