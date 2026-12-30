/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { bufferToStream, VSBuffer } from '../../../../base/common/buffer.js';
import { NullLogService } from '../../../log/common/log.js';
import { mock } from '../../../../base/test/common/mock.js';
import { IRequestService } from '../../../request/common/request.js';
import { IRequestOptions } from '../../../../base/parts/request/common/request.js';
import { allowedPayloadKeys, buildTelemetryDeckSignal, errorNameFromStack, hashClientUser, ITelemetryDeckSignal, ITelemetryDeckSignalContext, TelemetryDeckAppender, UnhandledErrorLimiter } from '../../node/telemetryDeckAppender.js';

suite('TelemetryDeckAppender', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const context: ITelemetryDeckSignalContext = {
		appId: 'app-1',
		clientUser: 'hashed-user',
		sessionId: 'session-1',
		appVersion: '1.138.0',
		commit: '0123456789abcdef',
		isTestMode: false,
		receivedAt: '2026-10-18T10:00:00.000Z',
	};

	test('allowlist: own events, a few core events, nothing else', () => {
		assert.deepStrictEqual(
			[allowedPayloadKeys('celiador/phoneCommand'), allowedPayloadKeys('UnhandledError'), allowedPayloadKeys('editorOpened'), allowedPayloadKeys('workbenchActionExecuted')],
			['all', ['uncaught_error_name', 'occurrences'], undefined, undefined]
		);
	});

	test('client user is a stable salted hash, never the machine id', () => {
		const a = hashClientUser('machine-1', 'salt');
		assert.deepStrictEqual(
			[a.length, a === hashClientUser('machine-1', 'salt'), a === hashClientUser('machine-1', 'other'), a.includes('machine')],
			[64, true, false, false]
		);
	});

	test('own event: forwards its keys, maps device common properties, drops the rest', () => {
		const signal = buildTelemetryDeckSignal('celiador/phoneCommand', {
			command: 'git.pr',
			count: 2,
			nested: { not: 'forwarded' },
			'common.platform': 'Mac',
			'common.platformVersion': '26.1',
			'common.nodeArch': 'arm64',
			'common.machineId': 'machine-1',
			'common.sqmId': 'sqm',
			sessionID: 'vscode-session',
		}, context);
		assert.deepStrictEqual(signal, {
			clientUser: 'hashed-user',
			sessionID: 'vscode-session',
			appID: 'app-1',
			type: 'celiador/phoneCommand',
			telemetryClientVersion: 'celiador-editor 1.138.0',
			receivedAt: '2026-10-18T10:00:00.000Z',
			payload: {
				'TelemetryDeck.AppInfo.version': '1.138.0',
				'TelemetryDeck.AppInfo.buildNumber': '0123456789',
				'TelemetryDeck.Device.platform': 'Mac',
				'TelemetryDeck.Device.systemVersion': '26.1',
				'TelemetryDeck.Device.architecture': 'arm64',
				command: 'git.pr',
				count: '2',
			},
		});
	});

	test('core error event: only the allowlisted keys survive, trusted values are unwrapped', () => {
		const signal = buildTelemetryDeckSignal('UnhandledError', {
			uncaught_error_name: { value: 'TypeError', isTrustedTelemetryValue: true },
			occurrences: 3,
			msg: 'secret message',
			callstack: 'at /Users/someone/project/file.ts:1',
			file: '/Users/someone/project/file.ts',
		}, { ...context, commit: undefined, isTestMode: true });
		assert.deepStrictEqual(signal, {
			clientUser: 'hashed-user',
			sessionID: 'session-1',
			appID: 'app-1',
			type: 'UnhandledError',
			telemetryClientVersion: 'celiador-editor 1.138.0',
			receivedAt: '2026-10-18T10:00:00.000Z',
			isTestMode: true,
			payload: {
				'TelemetryDeck.AppInfo.version': '1.138.0',
				uncaught_error_name: 'TypeError',
				occurrences: '3',
			},
		});
	});

	test('error name: the type only, never a message', () => {
		assert.deepStrictEqual(
			['TypeError: x is undefined\n    at f', 'Error: secret', 'Uncaught RangeError', 'secret project: Error', 'plain text', ''].map(errorNameFromStack),
			['TypeError', 'Error', 'RangeError', undefined, undefined, undefined]
		);
	});

	test('limiter: a week of one error every 8 seconds is a signal a day, and no occurrence is lost', () => {
		const limiter = new UnhandledErrorLimiter();
		const start = 1_000_000_000_000;
		const sent: number[] = [];
		let thrown = 0;
		for (let at = 0; at < 7 * UnhandledErrorLimiter.WINDOW_MS; at += 8000) {
			thrown++;
			const occurrences = limiter.take(`Error: request ${at} failed\n    at poll (main.js:1:2)`, 1, start + at);
			if (occurrences !== undefined) {
				sent.push(occurrences);
			}
		}
		assert.deepStrictEqual(sent, [1, 10800, 10800, 10800, 10800, 10800, 10800]);
		assert.strictEqual(thrown - sent.reduce((a, b) => a + b, 0), 10799); // still held for the next day
	});

	test('limiter: different errors are told apart, and capped together', () => {
		const limiter = new UnhandledErrorLimiter();
		const throwAll = (now: number) => Array.from({ length: 100 }, (_, i) => limiter.take(`Error\n    at f${i} (main.js)`, 1, now)).filter(sent => sent !== undefined);
		const start = 1_000_000_000_000;
		assert.strictEqual(throwAll(start).length, UnhandledErrorLimiter.MAX_PER_WINDOW);
		assert.strictEqual(throwAll(start + 1000).length, 0);
		assert.strictEqual(throwAll(start + UnhandledErrorLimiter.WINDOW_MS).length, UnhandledErrorLimiter.MAX_PER_WINDOW);
	});

	test('appender: a repeated error is sent once, without its message or stack; own events are not held back', async () => {
		const sent: ITelemetryDeckSignal[] = [];
		const requestService = new class extends mock<IRequestService>() {
			override async request(options: IRequestOptions) {
				sent.push(...JSON.parse(options.data!));
				return { res: { headers: {}, statusCode: 200 }, stream: bufferToStream(VSBuffer.fromString('')) };
			}
		};
		const appender = store.add(new TelemetryDeckAppender({ appId: 'app-1', machineId: 'machine-1', appVersion: '1.150.0', isTestMode: false }, requestService, new NullLogService()));
		for (let i = 0; i < 100; i++) {
			appender.log('UnhandledError', { callstack: 'TypeError: secret\n    at poll (/Users/someone/main.js:1:2)', msg: 'secret', count: 2 });
			appender.log('celiador/phoneCommand', { command: 'git.pr' });
		}
		await appender.flush();
		const errors = sent.filter(signal => signal.type === 'UnhandledError');
		assert.deepStrictEqual(errors.map(signal => signal.payload), [{ 'TelemetryDeck.AppInfo.version': '1.150.0', uncaught_error_name: 'TypeError', occurrences: '2' }]);
		assert.strictEqual(sent.length - errors.length, 100);
	});

	test('events off the allowlist produce no signal', () => {
		assert.strictEqual(buildTelemetryDeckSignal('editorOpened', { 'common.platform': 'Mac' }, context), undefined);
	});
});
