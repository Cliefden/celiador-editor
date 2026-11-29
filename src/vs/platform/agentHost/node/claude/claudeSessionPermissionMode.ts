/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../../base/common/uri.js';
import { type ClaudePermissionMode, type ClaudeProjectSettings, ClaudeSessionConfigKey, narrowClaudePermissionMode, narrowClaudeProjectSettings } from '../../common/claudeSessionConfigKeys.js'; // Celiador
import type { IAgentChatConfigurationTarget, IAgentConfigurationService } from '../agentConfigurationService.js';

/**
 * Read the live `permissionMode` of a chat (its own value over its session's)
 * from {@link IAgentConfigurationService}, narrowed to the SDK's
 * `PermissionMode` union (5/6 values, excluding `dontAsk`; sdk.d.ts:1560).
 * Returns `undefined` when the session's schema hasn't been registered or
 * carries a value that slipped past schema validation — callers pick the
 * fallback (the create-time intent at materialize, `'default'` at
 * the canUseTool gate, etc.).
 *
 * Called on every canUseTool entry, on every rebind, and before each
 * `session.send` so a mid-turn `SessionConfigChanged` action wins over
 * the materialize-time seed (plan S3.6).
 */
export function readClaudePermissionMode(
	configurationService: IAgentConfigurationService,
	ownerSession: URI,
	chat: URI,
): ClaudePermissionMode | undefined {
	return narrowClaudePermissionMode(
		configurationService.getChatConfigValues(claudeConfigTarget(ownerSession, chat))?.[ClaudeSessionConfigKey.PermissionMode],
	);
}

/**
 * Celiador: read whether a chat's session loads the repository's own
 * `.claude` settings. `undefined` when the schema hasn't been registered yet;
 * callers treat that as `'load'` (the upstream behaviour).
 */
export function readClaudeProjectSettings(
	configurationService: IAgentConfigurationService,
	ownerSession: URI,
	chat: URI,
): ClaudeProjectSettings | undefined {
	return narrowClaudeProjectSettings(
		configurationService.getChatConfigValues(claudeConfigTarget(ownerSession, chat))?.[ClaudeSessionConfigKey.ProjectSettings],
	);
}

/** The chat whose config a Claude runtime reads, with the session that owns its configuration. */
export function claudeConfigTarget(ownerSession: URI, chat: URI): IAgentChatConfigurationTarget {
	return { session: ownerSession.toString(), chat: chat.toString() };
}
