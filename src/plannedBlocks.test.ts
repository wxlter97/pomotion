import { describe, expect, it } from 'vitest';
import { makeT } from './i18n';
import { blockKey, blockStartText, currentBlocks, localDateString, startingBlocks } from './plannedBlocks';
import type { PlannedBlock, Task } from './types';

const t = makeT('es');
const today = '2026-08-26';
const b = (id: string, plannedStart: string, file: string | null = 'Trabajo'): PlannedBlock => ({
  id,
  name: id,
  plannedStart,
  file,
});
const task = (id: string, plannedStart: string | null, done = false) =>
  ({ id, name: id, plannedStart, done, file: 'Trabajo' }) as Task;

describe('startingBlocks', () => {
  it('avisa desde la hora exacta y durante el margen, no antes ni después', () => {
    const blocks = [b('A', '09:00')];
    expect(startingBlocks(blocks, 539)).toEqual([]);
    expect(startingBlocks(blocks, 540)).toHaveLength(1);
    expect(startingBlocks(blocks, 549)).toHaveLength(1);
    expect(startingBlocks(blocks, 550)).toEqual([]);
  });

  it('ordena por hora', () => {
    expect(startingBlocks([b('B', '09:05'), b('A', '09:00')], 546).map((x) => x.id)).toEqual(['A', 'B']);
  });
});

describe('currentBlocks', () => {
  const plannedBlocks = [b('A', '09:00'), b('Borrada', '10:00'), b('Casa', '11:00', 'Casa')];

  it('viendo hoy, las tareas en pantalla mandan sobre su contexto', () => {
    const data = {
      plannedBlocks,
      tasks: [task('A', '09:30'), task('Hecha', '12:00', true), task('Sin hora', null)],
      selectedDate: today,
      today,
    };
    expect(currentBlocks(data, 'Trabajo').map(blockKey)).toEqual(['Casa@11:00', 'A@09:30']);
  });

  it('viendo otro día, usa lo que mandó el server', () => {
    const data = { plannedBlocks, tasks: [task('X', '09:00')], selectedDate: '2026-08-27', today };
    expect(currentBlocks(data, 'Trabajo')).toEqual(plannedBlocks);
  });

  it('tolera una respuesta vieja sin plannedBlocks', () => {
    const data = { plannedBlocks: undefined as never, tasks: [], selectedDate: today, today };
    expect(currentBlocks(data, null)).toEqual([]);
  });
});

describe('blockStartText', () => {
  it('una, varias y recorte a 3', () => {
    expect(blockStartText([], t)).toBe('');
    expect(blockStartText([b('A', '09:00')], t)).toBe('09:00 · Es hora de «A».');
    expect(blockStartText([b('A', '09:00'), b('B', '09:00')], t)).toBe('Es hora de 2 tareas: A, B.');
    expect(blockStartText(['A', 'B', 'C', 'D'].map((n) => b(n, '09:00')), t)).toBe(
      'Es hora de 4 tareas: A, B, C…'
    );
  });
});

it('localDateString usa la fecha local', () => {
  expect(localDateString(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
});
