/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { friendlySignInError } from '../../signInErrors';

const gotrue = (message: string, status: number, code?: string) => Object.assign(new Error(message), { status, code });

test('maps GoTrue answers to a message and the next step to offer', () => {
  assert.deepEqual(
    [
      friendlySignInError(gotrue('Invalid login credentials', 400, 'invalid_credentials')),
      friendlySignInError(gotrue('Invalid login credentials', 400)),
      friendlySignInError(gotrue('Email not confirmed', 400)),
      friendlySignInError(gotrue('User already registered', 422, 'user_already_exists')),
      friendlySignInError(gotrue('Token has expired or is invalid', 403, 'otp_expired')),
      friendlySignInError(gotrue('Password should be at least 6 characters', 422, 'weak_password')),
      friendlySignInError(gotrue('For security purposes, you can only request this after 42 seconds.', 429)),
      friendlySignInError(gotrue('Signups not allowed for this instance', 422)),
    ].map(e => e.hint ?? null),
    ['code', 'code', 'code', 'signIn', null, null, null, 'signIn'],
  );
});

test('an unreachable server reads as a connection problem, an unknown error keeps its text', () => {
  assert.deepEqual(
    [friendlySignInError(new TypeError('fetch failed')).message, friendlySignInError(gotrue('Database error saving new user', 500)).message, friendlySignInError(undefined).message],
    ['Can\'t reach Celiador. Check your internet connection and try again.', 'Sign-in failed: Database error saving new user', 'Sign-in failed. Try again.'],
  );
});
