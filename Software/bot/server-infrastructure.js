const defaultStore = require('../api/_lib/discord-infrastructure-store');
const { fetchRobloxGames } = require('../api/_lib/roblox-games');
const { setTimeout: delay } = require('node:timers/promises');
const { compileBlueprint, buildPlan, snapshotHash, channelBody, roleBody, onboardingBody, onboardingQuestions, autoModBody, clone, manifest, same } = require('./server-blueprint');
const { readRulesScreening, syncRulesScreening } = require('./rules-screening');
const { ticketsEnabled } = require('./ticket-settings');

async function captureSnapshot(rest, guildId, botId, spec) {
    const root = `/guilds/${guildId}`;
    const [rawGuild, roles, channels, self, onboarding, autoMod, rulesScreening] = await Promise.all([
        rest.get(root), rest.get(`${root}/roles`), rest.get(`${root}/channels`), rest.get(`${root}/members/${botId}`),
        rest.get(`${root}/onboarding`).catch((error) => { if (error.status === 404) return { enabled: false, prompts: [], default_channel_ids: [] }; throw error; }),
        rest.get(`${root}/auto-moderation/rules`),
        spec.onboarding.syncRulesScreening ? readRulesScreening(rest, guildId) : null
    ]);
    const guild = Object.fromEntries(['id', 'name', 'owner_id', 'features', 'verification_level', 'explicit_content_filter',
        'default_message_notifications', 'rules_channel_id', 'public_updates_channel_id', 'safety_alerts_channel_id'].map((key) => [key, rawGuild[key] ?? null]));
    guild.features = [...(guild.features || [])].sort();
    const removableBots = {};
    for (const role of roles.filter((item) => item.tags?.bot_id && spec.bootstrap.removeBotRoleNames.some((name) => name.toLowerCase() === item.name.toLowerCase()))) {
        removableBots[role.tags.bot_id] = await rest.get(`${root}/members/${role.tags.bot_id}`).catch((error) => { if (error.status === 404) return null; throw error; });
    }
    return { guild, roles: roles.sort((a, b) => a.id.localeCompare(b.id)), channels, self: { roles: [...self.roles].sort(), user: { id: self.user.id } }, onboarding, autoMod, rulesScreening, removableBots };
}

function controlWithLayout(control, active) {
    if (!active) return control;
    const c = active.bindings.channel, r = active.bindings.role;
    const hasTickets = ticketsEnabled(active.spec);
    return { ...control, guildId: active.spec.guildId,
        infrastructure: active,
        startupContentSync: { rulesChannelId: c.rules, infoChannelId: c.info, rolesChannelId: c.roles, staffInfoChannelId: c['staff-info'], gameTestInfoChannelId: '' },
        ticketSystem: hasTickets
            ? { ...control.ticketSystem, enabled: true, categoryChannelId: c['category:tickets'], panelChannelId: c.help, helperRoleIds: [r.staff, r.owner].filter(Boolean) }
            : { enabled: false, categoryChannelId: null, panelChannelId: null, panelMessageId: null, helperRoleIds: [] },
        levelSystem: { ...control.levelSystem, enabled: active.spec.levels.enabled ?? manifest.levels.enabled,
            attachmentUnlockLevel: active.spec.levels.attachmentUnlockLevel ?? manifest.levels.attachmentUnlockLevel,
            mentionLevelUps: active.spec.levels.mentionLevelUps ?? manifest.levels.mentionLevelUps,
            announcementChannelId: c['level-ups'] }
    };
}

async function rankGameCategories(games, channels, bindings, fetchGames, logger) {
    const livePositions = new Map(channels.filter((channel) => channel.type === 4)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
        .map((channel, index) => [channel.id, index]));
    const position = (game) => livePositions.get(bindings?.[`category:game-${game.key}`]) ?? livePositions.size;
    const orderedGames = [...games].sort((a, b) => position(a) - position(b));
    const universeIds = games.filter((game) => game.universeId !== undefined).map((game) => game.universeId);
    if (games.length > 1 && universeIds.length) {
        try {
            const rows = await fetchGames(universeIds);
            const playerCounts = new Map(rows.map(({ universeId, playing }) => [universeId, playing]));
            if (universeIds.some((id) => !Number.isSafeInteger(playerCounts.get(id)) || playerCounts.get(id) < 0)) {
                throw new Error('Roblox did not return a player count for every linked game.');
            }
            orderedGames.sort((a, b) => (playerCounts.get(b.universeId) ?? -1) - (playerCounts.get(a.universeId) ?? -1));
        } catch (error) {
            logger.error('[server-infrastructure] Kept the current game category order:', error.message);
        }
    }
    return orderedGames.map((game) => game.key);
}

function operationPriority(op, blueprint) {
    if (op.kind === 'channel') {
        const type = blueprint.channels.find((channel) => channel.key === op.key).type;
        return type === 4 ? 20 : [0, 2].includes(type) ? 30 : 50;
    }
    return { remove_bot: 5, role: 10, owner_role: 10, everyone: 15, guild: 40, delete_automod: 55, automod: 55,
        delete_channel: 60, delete_role: 65, sort_roles: 70, sort_channels: 75, rules_screening: 78, content: 80, onboarding: 90 }[op.kind] ?? 100;
}

async function applyPlan({ blueprint, plan, snapshot, rest, saveResources, finishContent, closeTicket, progress, guard, wait = delay }) {
    const bindings = clone(plan.bindings);
    const root = `/guilds/${blueprint.guildId}`;
    const reason = 'Apply reviewed RoDark Studios server configuration';
    const write = async (method, path, body) => {
        guard();
        try { return await rest[method](path, { ...(body !== undefined ? { body } : {}), reason }); }
        catch (error) { if (method === 'delete' && error.status === 404 && Number(error.code) !== 0) return null; throw error; }
    };
    const communityChannels = () => {
        const targets = { rules_channel_id: bindings.channel.rules, public_updates_channel_id: bindings.channel['staff-info'],
            safety_alerts_channel_id: bindings.channel['moderation-log'] };
        if (Object.values(targets).some(id => !id)) throw new Error('Create the replacement Community channels before removing old channels.');
        return targets;
    };
    async function updateCommunityChannels(settings = {}, live = null) {
        live ||= await rest.get(root);
        // Discord can silently ignore rules/updates channel assignments unless
        // COMMUNITY is included in this PATCH, even when already enabled. Preserve
        // all current features rather than replacing them with only COMMUNITY.
        return write('patch', root, { ...settings, ...communityChannels(),
            features: [...new Set([...(live.features || []), 'COMMUNITY'])] });
    }
    // Verify persisted assignments before allowing deletion, including after repairs.
    async function confirmCommunityChannels() {
        const targets = communityChannels();
        let mismatches = [];
        for (const pause of [0, 500, 1000, 2000, 4000]) {
            if (pause) await wait(pause);
            guard();
            const live = await rest.get(root);
            mismatches = Object.entries(targets).filter(([key, id]) => live[key] !== id)
                .map(([key, id]) => `${key}: expected ${id}, received ${live[key] ?? 'none'}`);
            if (!live.features?.includes('COMMUNITY')) mismatches.push('COMMUNITY is not enabled');
            if (!mismatches.length) return;
            if (pause !== 4000) await updateCommunityChannels({}, live);
        }
        throw new Error(`Discord has not confirmed the replacement Community channels (${mismatches.join('; ')}). Old channels were kept. Click Deploy again to resume.`);
    }
    async function deleteRetiredChannel(op) {
        if (Object.values(bindings.channel).includes(op.id)) throw new Error(`Refusing to delete a retained channel: ${op.label}`);
        for (const pause of [0, 1000, 2000, 4000, 8000]) {
            if (pause) {
                await progress({ label: `Waiting for Discord to release the old Community channel: ${op.label}` });
                await wait(pause);
                await confirmCommunityChannels();
            }
            try { await write('delete', `/channels/${op.id}`); return; }
            catch (error) {
                if (Number(error.code) !== 50074 || pause === 8000) {
                    throw new Error(`${op.label} failed: ${error.message}. Click Deploy again to resume the remaining cleanup.`, { cause: error });
                }
            }
        }
    }
    const operations = [...plan.operations].sort((a, b) => operationPriority(a, blueprint) - operationPriority(b, blueprint));
    if (snapshot.onboarding.enabled && operations.some((op) => ['delete_channel', 'onboarding'].includes(op.kind))) {
        await write('put', `${root}/onboarding`, { enabled: false });
        await progress({ label: 'Temporarily pause onboarding while its channels are replaced' });
    }
    let deletionReady = false;
    for (const [index, op] of operations.entries()) {
        guard();
        if (op.kind === 'role') {
            const role = blueprint.roles.find((item) => item.key === op.key);
            const currentId = bindings.role[op.key];
            const result = await write(currentId ? 'patch' : 'post', currentId ? `${root}/roles/${currentId}` : `${root}/roles`, roleBody(role));
            bindings.role[op.key] = result.id;
            await saveResources(bindings);
        } else if (op.kind === 'owner_role') {
            await write('patch', `${root}/roles/${bindings.role.owner}`, { hoist: true,
                ...(blueprint.spec.bootstrap.ownerRoleMentionable !== undefined ? { mentionable: blueprint.spec.bootstrap.ownerRoleMentionable } : {}) });
        } else if (op.kind === 'everyone') {
            await write('patch', `${root}/roles/${blueprint.guildId}`, { permissions: blueprint.everyonePermissions });
        } else if (op.kind === 'channel') {
            const channel = blueprint.channels.find((item) => item.key === op.key);
            const currentId = bindings.channel[op.key];
            const existing = currentId ? await rest.get(`/channels/${currentId}`) : null;
            const payload = channelBody(channel, bindings, existing);
            // Avoid disarming an already armed trap for an unrelated channel edit.
            if (existing && channel.profile === 'honeypot') delete payload.permission_overwrites;
            const result = await write(currentId ? 'patch' : 'post', currentId ? `/channels/${currentId}` : `${root}/channels`, payload);
            bindings.channel[op.key] = result.id;
            bindings.tag ||= {};
            for (const tag of channel.tags || []) {
                const actual = result.available_tags?.find((item) => item.name === tag.name);
                if (actual) bindings.tag[`${channel.key}/${tag.key}`] = actual.id;
            }
            await saveResources(bindings);
            // REQUIRE_TAG is an edit setting on Discord versions that omit it at creation.
            if (!currentId && channel.type === 15 && payload.flags) await write('patch', `/channels/${result.id}`, { flags: payload.flags });
        } else if (op.kind === 'guild') {
            await updateCommunityChannels({ ...blueprint.spec.settings, name: blueprint.spec.name });
            await confirmCommunityChannels();
        } else if (op.kind === 'delete_channel') {
            if (!deletionReady) { await confirmCommunityChannels(); deletionReady = true; }
            await deleteRetiredChannel(op);
            await closeTicket(op.id);
        } else if (op.kind === 'delete_role') {
            await write('delete', `${root}/roles/${op.id}`);
        } else if (op.kind === 'remove_bot') {
            await write('delete', `${root}/members/${op.id}`);
        } else if (op.kind === 'automod') {
            const rule = blueprint.spec.autoModerationRules.find(item => item.triggerType === op.triggerType);
            const body = autoModBody(rule);
            if (op.id) delete body.trigger_type; // Trigger type is immutable on edits.
            try { await write(op.id ? 'patch' : 'post', `${root}/auto-moderation/rules${op.id ? `/${op.id}` : ''}`, body); }
            catch (error) { throw new Error(`${op.label} failed: ${error.message}. Check this rule in Discord Server Settings → Safety Setup → AutoMod, then click Deploy again.`, { cause: error }); }
        } else if (op.kind === 'delete_automod') {
            try { await write('delete', `${root}/auto-moderation/rules/${op.id}`); }
            catch (error) { throw new Error(`${op.label} failed: ${error.message}. The rule must be explicitly retained in the definition or removed in Discord.`, { cause: error }); }
        } else if (op.kind === 'sort_roles') {
            const rows = [...blueprint.roles].reverse().filter((role) => bindings.role[role.key]).map((role, i) => ({ id: bindings.role[role.key], position: i + 1 }));
            if (blueprint.spec.bootstrap.botAboveOwner) rows.push({ id: bindings.role.owner, position: rows.length + 1 });
            await write('patch', `${root}/roles`, rows);
        } else if (op.kind === 'sort_channels') {
            // Individual channel updates already set parents. Discord permits
            // at most one parent change in a bulk positioning request.
            await write('patch', `${root}/channels`, blueprint.channels.map((channel) => ({ id: bindings.channel[channel.key], position: channel.position })));
        } else if (op.kind === 'rules_screening') {
            await syncRulesScreening({ rest, spec: blueprint.spec, write, guard, wait });
        } else if (op.kind === 'content') {
            await finishContent({ version: blueprint.version, spec: blueprint.spec, bindings });
        } else if (op.kind === 'onboarding') {
            const current = await rest.get(`${root}/onboarding`);
            const updated = await write('put', `${root}/onboarding`, onboardingBody(blueprint, bindings, current));
            // Save only the questions still present, even when removing one shifts their order.
            bindings.prompt = {}; bindings.option = {};
            for (const [index, { key, choices }] of onboardingQuestions(blueprint.spec).entries()) {
                const prompt = updated.prompts[index]; bindings.prompt[key] = prompt.id;
                choices.forEach((choice, choiceIndex) => { bindings.option[`${key}/${choice.key}`] = prompt.options[choiceIndex].id; });
            }
            await saveResources(bindings);
        } else throw new Error(`Unsupported deployment operation: ${op.kind}`);
        await progress({ label: op.label, completed: index + 1, total: operations.length });
    }
    // A channel removal may pause onboarding even when the questions themselves are unchanged.
    if (snapshot.onboarding.enabled && operations.some((op) => op.kind === 'delete_channel') && !operations.some((op) => op.kind === 'onboarding')) {
        await write('put', `${root}/onboarding`, { enabled: true });
    }
    return bindings;
}

function createInfrastructureWorker(client, { store = defaultStore, finishContent, closeTicket, beforeApply, onProgress,
    logger = console, now = Date.now, fetchGames = fetchRobloxGames } = {}) {
    let busy = false, lastDriftCheck = 0, dirty = true, currentState = null;
    async function tick(control, ordinarySync) {
        if (busy || !client.isReady()) return;
        busy = true;
        try {
            const blueprint = compileBlueprint(control);
            if (control.guildId && control.guildId !== blueprint.guildId) throw new Error('Configured bot guild differs from discord/server.json.');
            if (!client.guilds.cache.has(blueprint.guildId)) throw new Error('The bot is not in the server defined in discord/server.json.');
            currentState = await store.getState(blueprint.guildId);
            if (currentState.maintenance) await beforeApply?.();
            await store.withGuildLock(blueprint.guildId, async (lease) => {
                await store.recoverInterrupted(blueprint.guildId);
                currentState = await store.getState(blueprint.guildId);
                const job = await store.claimJob(blueprint.guildId);
                if (job) {
                    try {
                        if (job.version !== blueprint.version) {
                            await store.finish(job.id, 'stale', 'The website and bot configuration changed or have not finished updating. Refresh and click Deploy again.');
                            return;
                        }
                        const tickets = await store.openTicketIds(blueprint.guildId);
                        const snapshot = await captureSnapshot(client.rest, blueprint.guildId, client.user.id, blueprint.spec);
                        if (job.status === 'previewing') {
                            const gameCategoryOrder = await rankGameCategories(blueprint.spec.games, snapshot.channels,
                                currentState.resources?.channel, fetchGames, logger);
                            const planned = compileBlueprint(control, blueprint.spec, gameCategoryOrder);
                            const plan = buildPlan(planned, snapshot, currentState, tickets);
                            if (job.auto_apply && plan.errors.length) await store.finish(job.id, 'failed', plan.errors.join(' '));
                            else if (job.auto_apply && !plan.operations.length) {
                                if (!same(currentState.active.gameCategoryOrder ?? blueprint.gameCategoryOrder, gameCategoryOrder)) {
                                    await store.activate(blueprint.guildId, { ...currentState.active, gameCategoryOrder }, currentState.resources);
                                }
                                await store.finish(job.id, 'succeeded');
                            } else {
                                // Atomically queue application so closing the browser or restarting loses no authorization.
                                await store.ready(job.id, plan, job.auto_apply);
                            }
                        } else {
                            if (!job.plan || job.plan.errors.length || new Date(job.expires_at).getTime() <= now() ||
                                job.plan.fingerprint !== snapshotHash(snapshot, tickets, job.plan.initial)) {
                                await store.finish(job.id, 'stale', 'Discord changed after the deployment check, or the check expired. Click Deploy to try again.');
                                return;
                            }
                            // Recompute trusted operations; never execute plan data supplied by a browser.
                            const planned = compileBlueprint(control, blueprint.spec, job.plan.gameCategoryOrder);
                            const plan = buildPlan(planned, snapshot, currentState, tickets);
                            if (plan.errors.length) throw new Error(plan.errors.join(' '));
                            lease.assertHeld();
                            await store.beginApply(blueprint.guildId, plan.bindings);
                            currentState = { ...currentState, maintenance: true };
                            await beforeApply?.();
                            const bindings = await applyPlan({ blueprint: planned, plan, snapshot, rest: client.rest,
                                guard: lease.assertHeld,
                                saveResources: (resources) => store.saveResources(blueprint.guildId, resources),
                                progress: async (entry) => { await store.progress(job.id, entry); await onProgress?.(); },
                                finishContent: (active) => finishContent(active, job.actor), closeTicket });
                            const live = await captureSnapshot(client.rest, blueprint.guildId, client.user.id, blueprint.spec);
                            const verified = buildPlan(planned, live, { initialized: true, resources: bindings, active: { version: blueprint.version } }, await store.openTicketIds(blueprint.guildId));
                            if (verified.errors.length || verified.operations.length) throw new Error(`Verification found remaining changes: ${[...verified.errors, ...verified.operations.map((op) => op.label)].slice(0, 8).join('; ')}. Click Deploy again to finish.`);
                            await store.activate(blueprint.guildId, { version: blueprint.version, spec: blueprint.spec, bindings,
                                gameCategoryOrder: planned.gameCategoryOrder }, bindings);
                            await store.finish(job.id, 'succeeded');
                            dirty = false; lastDriftCheck = now();
                        }
                    } catch (error) {
                        logger.error('[server-infrastructure]', error);
                        await store.finish(job.id, 'failed', error.message);
                    }
                    currentState = await store.getState(blueprint.guildId);
                }
                if (currentState.maintenance) return;
                const effective = controlWithLayout(control, currentState.active);
                await ordinarySync?.(effective);
                // Event-driven invalidation plus a periodic refresh also catches events lost on reconnect.
                if (currentState.initialized && now() - lastDriftCheck > (dirty ? 30_000 : 5 * 60_000)) {
                    const deployed = compileBlueprint(control, currentState.active.spec, currentState.active.gameCategoryOrder);
                    const live = await captureSnapshot(client.rest, blueprint.guildId, client.user.id, deployed.spec);
                    const plan = buildPlan(deployed, live, currentState, await store.openTicketIds(blueprint.guildId));
                    await store.setDrift(blueprint.guildId, plan.operations.length || plan.errors.length ? {
                        changes: plan.operations.map((op) => op.label), errors: plan.errors, detectedAt: new Date(now()).toISOString()
                    } : null);
                    dirty = false; lastDriftCheck = now();
                }
            });
        } finally { busy = false; }
    }
    return { tick, markDirty: () => { dirty = true; }, getState: () => currentState, isBusy: () => busy,
        effectiveControl: (control) => controlWithLayout(control, currentState?.active) };
}

module.exports = { captureSnapshot, applyPlan, createInfrastructureWorker, controlWithLayout, operationPriority };
