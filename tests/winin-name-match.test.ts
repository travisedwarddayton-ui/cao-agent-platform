import { describe, it, expect } from 'vitest';
import { namesMatch, firstNamesMatch, foldName } from '../src/winin/name-match.js';

describe('winin name matcher — tolerant first-name policy', () => {
  it('exact match passes', () => {
    expect(namesMatch('Antonio Rigual', 'Antonio Rigual')).toBe(true);
  });

  it('absorbs IWCS display truncation of the last name (the reported bug)', () => {
    expect(namesMatch('Antonio Rigual', 'Antonio Rigu')).toBe(true);
    expect(namesMatch('Edwin Ramirez', 'Edwin Ramir')).toBe(true);
  });

  it('folds accents (José/Jose, ñ/n)', () => {
    expect(namesMatch('José Rodríguez', 'Jose Rodriguez')).toBe(true);
    expect(namesMatch('Núñez', 'Nunez')).toBe(true);
    expect(namesMatch('Yesenía Torres', 'Yesenia Torres')).toBe(true);
  });

  it('accepts common Spanish nicknames on the first name', () => {
    expect(namesMatch('Jose Perez', 'Pepe Perez')).toBe(true);
    expect(namesMatch('Francisco Diaz', 'Paco Diaz')).toBe(true);
    expect(namesMatch('Guadalupe Colon', 'Lupe Colon')).toBe(true);
    expect(namesMatch('Ignacio Rivera', 'Nacho Rivera')).toBe(true);
  });

  it('tolerates a single-character spelling slip', () => {
    expect(namesMatch('Cristian Lopez', 'Christian Lopez')).toBe(true);
  });

  it('keeps legacy word-order / extra-middle-name tolerance', () => {
    expect(namesMatch('Maria Isabel Colon', 'Maria Colon')).toBe(true);
  });

  it('REFUSES a genuinely different first name (shared-phone / wrong-person guard)', () => {
    expect(namesMatch('Franklin Corniel Mejia', 'Maria Garcia')).toBe(false);
    expect(namesMatch('Pedro Ithier', 'Juan Ithier')).toBe(false);
    expect(namesMatch('Maria Garcia', 'Jose Rodriguez')).toBe(false);
  });

  it('firstNamesMatch handles prefix truncation directly', () => {
    expect(firstNamesMatch('Alejandro', 'Alej')).toBe(true);
    expect(firstNamesMatch('Roberto', 'Beto')).toBe(true);
    expect(firstNamesMatch('Pedro', 'Juan')).toBe(false);
  });

  it('foldName strips accents and punctuation', () => {
    expect(foldName('José Ángel Núñez-Díaz')).toBe('jose angel nunez diaz');
  });
});
