import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlocked, kycProgress, onboardingStep, setupOpen, shipReady } from '../lib/onboarding.js';

const me = (agreementAccepted, kycStatus, kycEnforced = true) => ({ onboarding: { agreementAccepted, kycStatus, kycEnforced } });

test('the next step follows agreement then KYC', () => {
  assert.equal(onboardingStep(me(false, 'unsubmitted')), 'agreement');
  assert.equal(onboardingStep(me(true, 'unsubmitted')), 'kyc');
  assert.equal(onboardingStep(me(true, 'rejected')), 'kyc');
  assert.equal(onboardingStep(me(true, 'pending_review')), 'review');
  assert.equal(onboardingStep(me(true, 'verified')), 'done');
});

test('with the KYC gate switched off only the agreement is a step', () => {
  assert.equal(onboardingStep(me(false, 'unsubmitted', false)), 'agreement');
  assert.equal(onboardingStep(me(true, 'unsubmitted', false)), 'done');
});

test('an API without onboarding data never locks anyone out', () => {
  assert.equal(onboardingStep({}), 'done');
  assert.equal(onboardingStep(null), 'done');
});

test('only agreement and KYC steps block pages, and KYC / profile / support stay open', () => {
  assert.equal(isBlocked('agreement', '/dashboard'), true);
  assert.equal(isBlocked('agreement', '/settings/kyc'), true); // agreement first, always
  assert.equal(isBlocked('kyc', '/orders'), true);
  assert.equal(isBlocked('kyc', '/settings/kyc'), false);
  assert.equal(isBlocked('kyc', '/support/tickets'), false);
  assert.equal(isBlocked('review', '/orders'), false);
  assert.equal(isBlocked('done', '/orders'), false);
});

test('KYC progress counts completed steps and hides once verified', () => {
  const p = (a, k) => kycProgress(me(a, k));
  assert.deepEqual([p(false, 'unsubmitted').done, p(false, 'unsubmitted').steps[0].state], [0, 'current']);
  assert.equal(p(true, 'unsubmitted').done, 1);
  assert.equal(p(true, 'unsubmitted').steps[1].state, 'current');
  assert.equal(p(true, 'pending_review').done, 2);
  assert.equal(p(true, 'pending_review').steps[2].state, 'current');
  assert.match(p(true, 'rejected').steps[1].hint, /Rejected/);
  assert.equal(p(true, 'verified'), null);
  assert.equal(kycProgress(null), null);
});

test('the setup cards show until every step is done, then the status is not asked again', () => {
  const setup = (warehouse, couriers, wallet) => ({ ...me(true, 'verified'), setup: { warehouse, couriers, wallet } });
  for (const missing of [[false, true, true], [true, false, true], [true, true, false]]) {
    assert.equal(shipReady(setup(...missing)), false);
    assert.equal(setupOpen(setup(...missing)), true);
  }
  assert.equal(shipReady(setup(true, true, true)), true);
  assert.equal(setupOpen(setup(true, true, true)), false);
  assert.equal(setupOpen({ ...setup(true, true, true), ...me(true, 'pending_review') }), true); // KYC card still up
  assert.equal(setupOpen(null), false); // nothing known yet, or an older API
  assert.equal(shipReady({}), true);
});
