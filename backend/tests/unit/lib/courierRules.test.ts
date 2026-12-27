import { describe, expect, it } from 'vitest';
import { courierKey, orderByStrategy, ruleFits, ruleZones, type Candidate, type CourierRule } from '../../../src/lib/courierRules.js';

const rule = (over: Partial<CourierRule> = {}): CourierRule => ({ id: 'r', name: 'R', weightOp: 'up_to', weightG: 2000, zone: 'pan_india', payment: 'any', valueOp: 'above', valuePaise: 0, couriers: ['Delhivery', 'XpressBees'], strategy: 'cost', priority: 'high', active: true, ...over });
const parcel = (over = {}) => ({ weightG: 1500, isCod: true, orderValuePaise: 90_000, ...over });
const anywhere = new Set(['pan_india'] as const);

describe('ruleFits', () => {
  it.each([
    ['up to: the limit itself fits', { weightOp: 'up_to' }, { weightG: 2000 }, true],
    ['up to: one gram over does not', { weightOp: 'up_to' }, { weightG: 2001 }, false],
    ['above: the limit itself does not fit', { weightOp: 'above' }, { weightG: 2000 }, false],
    ['equal weight', { weightOp: 'equal' }, { weightG: 2000 }, true],
    ['COD rule, prepaid order', { payment: 'cod' }, { isCod: false }, false],
    ['prepaid rule, prepaid order', { payment: 'prepaid' }, { isCod: false }, true],
    ['above 0 means any value, a free order too', { valuePaise: 0 }, { orderValuePaise: 0 }, true],
    ['above ₹900 does not take ₹900', { valuePaise: 90_000 }, {}, false],
    ['below ₹900 does not take ₹900', { valueOp: 'below', valuePaise: 90_000 }, {}, false],
    ['equal value', { valueOp: 'equal', valuePaise: 90_000 }, {}, true],
    ['switched off', { active: false }, {}, false],
    ['another zone', { zone: 'mumbai' }, {}, false],
  ] as [string, Partial<CourierRule>, object, boolean][])('%s', (_n, r, p, fits) => expect(ruleFits(rule(r), parcel(p), new Set(anywhere))).toBe(fits));
});

describe('ruleZones', () => {
  it.each([
    ['110001', 'New Delhi', 'metro', ['delhi_ncr', 'metro']],
    ['121001', 'Faridabad', 'tier1', ['delhi_ncr', 'metro']], // NCR although the directory calls it tier 1
    ['201310', 'Greater Noida', null, ['delhi_ncr', 'metro']],
    ['400703', 'Navi Mumbai', 'metro', ['mumbai', 'metro']],
    ['560001', 'Bengaluru', 'metro', ['bangalore', 'metro']],
    ['600001', 'Chennai', 'metro', ['metro']],
    ['302001', 'Jaipur', 'tier1', []],
    ['452001', 'Indore', 'tier2', ['tier2']],
    ['999999', null, null, []],
  ] as const)('%s %s', (pin, city, zone, extra) => expect([...ruleZones(pin, city, zone)].sort()).toEqual(['pan_india', ...extra].sort()));
});

describe('ruleZones: states', () => {
  it.each([['Tamil Nadu', 'Tamil Nadu'], ['WB', 'West Bengal'], ['Orissa', 'Odisha'], ['Jammu & Kashmir', 'Jammu and Kashmir']])('%s is %s', (typed, state) => expect([...ruleZones('999999', null, null, typed)]).toEqual(['pan_india', state]));
  it('a metro city is in its state too', () => expect([...ruleZones('400001', 'Mumbai', 'metro', 'Maharashtra')]).toEqual(['pan_india', 'mumbai', 'metro', 'Maharashtra']));
  it('an unknown state adds nothing', () => expect([...ruleZones('999999', null, null, 'Atlantis')]).toEqual(['pan_india']));
});

describe('orderByStrategy', () => {
  const c = (courier: string, total: number, minDays: number, serviceCode = 's'): Candidate => ({ providerCode: courierKey(courier), serviceCode, courier, service: courier, total, minDays, maxDays: minDays + 2 });
  const list = [c('Delhivery', 90, 2, 'big'), c('Delhivery', 70, 4, 'small'), c('Xpressbees', 80, 3), c('Blue Dart', 10, 1)];
  const order = (r: Partial<CourierRule>, f?: Map<string, number>) => orderByStrategy(rule(r), list, f).map((x) => x.total);
  it('uses only the rule\'s couriers, whatever the spelling, cheapest first', () => expect(order({})).toEqual([70, 80, 90]));
  it('fastest first', () => expect(order({ strategy: 'speed' })).toEqual([90, 80, 70]));
  it('manual keeps the seller\'s order, cheapest service of each courier first', () => expect(order({ strategy: 'manual', couriers: ['XpressBees', 'Delhivery'] })).toEqual([80, 70, 90]));
  it('best record first; without records, by cost', () => {
    expect(order({ strategy: 'performance' }, new Map([['delhivery', 0.3], ['xpressbees', 0.1]]))).toEqual([80, 70, 90]);
    expect(order({ strategy: 'performance' })).toEqual([70, 80, 90]);
  });
  it('Shadowfax is not Shadowfax Surface', () => expect(courierKey('Shadowfax')).not.toBe(courierKey('Shadowfax Surface')));
});
