import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateParts,
  fieldDate,
  monthIn,
  monthNames,
  monthOfDay,
  monthSerial,
  showsDate,
} from '../../../../src/core/controller/dates.js';

const date = dateParts('2026-08-12');
const english = monthNames('en');
const august = monthSerial(date);

test('a calendar heading names its month in the language of the page', () => {
  for (const [language, heading] of [
    ['en', 'August 2026'],
    ['de', 'Aug. 2026'],
    ['ja', '2026年8月'],
    ['ko', '2026년 8월'],
    ['ru', 'Август 2026'],
    ['lt', '2026 m. rugpjūčio mėn.'],
    ['not a language', 'AUGUST, 2026'],
  ]) {
    assert.equal(monthIn(heading, monthNames(language)), august, language);
  }
  assert.equal(monthIn('Aug 2026 Sep 2026', english, 1), august + 1);
  assert.equal(monthIn('Aug – Sep 2026', english, 1), august + 1, 'two months can share a year');
  assert.equal(monthIn('Aug 2026', english, 1), august);
  assert.equal(monthIn('August', english), undefined);
  assert.equal(monthIn('2026', english), undefined);
  assert.equal(monthIn('', english), undefined);
});

test('the attributes of a day name its month only for the same day', () => {
  assert.equal(monthOfDay('2026-08-12', 12, english), august);
  assert.equal(monthOfDay('2026-08-11T22:00:00Z', 12, english), undefined, 'another time zone shifts the day');
  assert.equal(monthOfDay('Wednesday, August 12th, 2026', 12, english), august);
});

test('a text shows a date in any common order', () => {
  for (const text of ['Aug 12, 2026', '12.08.2026', '08/12/26', '2026-08-12', 'Wed, 12 August']) {
    assert.equal(showsDate(text, date, { names: english }), true, text);
  }
  for (const text of ['Aug 12, 2025', '12/9/2026', 'August 2026', '8/12', 'Choose a date', '']) {
    assert.equal(showsDate(text, date, { names: english }), false, text);
  }
});

test('a typed date follows the hint, the current value or the language of the page', () => {
  for (const [expected, hint, text, lang] of [
    ['08/12/2026', 'MM/DD/YYYY', '', ''],
    ['12.08.2026', 'TT.MM.JJJJ', '', 'de'],
    ['12/08/2026', 'jj/mm/aaaa', '', 'fr'],
    ['8/12/26', 'm/d/yy', '', ''],
    ['12.08.2026', 'дд.мм.гггг', '', 'ru'],
    ['2026-08-12', 'Date', '2025-01-01', ''],
    ['08/12/2026', 'Pick a date', '', ''],
    ['12.08.2026', '', '', 'de'],
  ]) {
    assert.equal(fieldDate(date, { hint, text, lang }), expected, hint || text || lang);
  }
});

test('numeric date verification respects year-first dates and the field pattern', () => {
  for (const [text, hint, matches] of [
    ['2026-12-08', '', false],
    ['Selected: 2026/12/08', 'DD/MM/YYYY', false],
    ['2026-08-12', 'DD/MM/YYYY', true],
    ['12/08/2026', 'MM/DD/YYYY', false],
    ['12/08/2026', 'DD/MM/YYYY', true],
    ['08/12/26', 'dd/mm/yy', false],
    ['26.08.12', 'yy.mm.dd', true],
    ['2026.12.08', 'yyyy.dd.mm', true],
    ['2026/12/08', '', false],
    ['12 August, 2026 (07.30.00)', '', true],
    ['12/08/2026', 'Choose a date', true],
    ['08/12/2026', '', true],
    ['12 August', 'MM/DD/YYYY', true],
  ]) {
    assert.equal(showsDate(text, date, { names: english, hint }), matches, `${text} (${hint})`);
  }
});

test('date verification checks all dates in the text without transposing ISO dates', () => {
  const cases = [
    ['2026-08-01 to 2026-08-12', '', true],
    ['1 2 3 12/08/2026', '', true],
    ['1 2 12/08/2026', 'DD/MM/YYYY', true],
    ['2026-08-01 to 12/08/2026', 'DD/MM/YYYY', true],
    ['12/08/2026 to 2026-08-13', 'DD/MM/YYYY', true],
    ['2026-08-01 to August 12', '', true],
    ['2026-12-08', 'YYYY-DD-MM', false],
    ['2026-08-01 to 2026-12-08', '', false],
  ];
  for (const [text, hint, matches] of cases) {
    assert.equal(showsDate(text, date, { names: english, hint }), matches, text);
  }
});
