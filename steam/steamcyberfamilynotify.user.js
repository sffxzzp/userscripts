// ==UserScript==
// @name         Steam Cyber Family Nofify
// @namespace    https://github.com/sffxzzp
// @version      0.85
// @description  show recent purchase of your steam cyber family (will exclude what you already have)
// @author       sffxzzp
// @match        *://*/*
// @exclude      *://*.humblebundle.com/*
// @icon         https://store.steampowered.com/favicon.ico
// @grant        GM_addStyle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @connect      api.steampowered.com
// @require      https://cdn.jsdelivr.net/npm/long@5.2.3/umd/index.min.js
// @require      https://cdn.jsdelivr.net/npm/protobufjs@7.4.0/dist/light/protobuf.min.js
// @updateURL    https://github.com/sffxzzp/userscripts/raw/master/steam/steamcyberfamilynotify.user.js
// @downloadURL  https://github.com/sffxzzp/userscripts/raw/master/steam/steamcyberfamilynotify.user.js
// ==/UserScript==

(function () {
    'use strict';

    var util = (function () {
        var xhr = function (opts) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    url: opts.url,
                    responseType: opts.type,
                    timeout: 300000,
                    onload: (res) => resolve({ response: res, body: res.response }),
                    onerror: reject,
                    ontimeout: reject,
                });
            });
        };

        var schema = { nested: {
            FgForUserRequest: { fields: { include_family_group_response: { type: 'bool', id: 2 } } },
            FgForUserResponse: { fields: { family_groupid: { type: 'uint64', id: 1 }, is_not_member_of_any_group: { type: 'bool', id: 2 }, family_group: { type: 'FgResponse', id: 8 } } },
            FgRequest: { fields: { family_groupid: { type: 'uint64', id: 1 } } },
            FgResponse: { fields: { members: { type: 'FamilyGroupMember', id: 2, rule: 'repeated' } } },
            FamilyGroupMember: { fields: { steamid: { type: 'fixed64', id: 1 }, cooldown_seconds_remaining: { type: 'uint32', id: 4 } } },
            SharedAppsRequest: { fields: { family_groupid: { type: 'fixed64', id: 1 }, include_own: { type: 'bool', id: 2 } } },
            SharedAppsResponse: { fields: { apps: { type: 'SharedApp', id: 1, rule: 'repeated' }, owner_steamid: { type: 'fixed64', id: 2 } } },
            SharedApp: { fields: { appid: { type: 'uint32', id: 1 }, owner_steamids: { type: 'fixed64', id: 2, rule: 'repeated' }, name: { type: 'string', id: 6 }, exclude_reason: { type: 'int32', id: 10 }, rt_time_acquired: { type: 'uint32', id: 11 } } },
            OwnedGamesRequest: { fields: { steamid: { type: 'uint64', id: 1 }, include_appinfo: { type: 'bool', id: 2 }, include_played_free_games: { type: 'bool', id: 3 } } },
            OwnedGamesResponse: { fields: { games: { type: 'OwnedGame', id: 2, rule: 'repeated' } } },
            OwnedGame: { fields: { appid: { type: 'int32', id: 1 }, name: { type: 'string', id: 2 }, playtime_2weeks: { type: 'int32', id: 3 }, img_icon_url: { type: 'string', id: 5 } } },
            LinkDetailsRequest: { fields: { steamids: { type: 'uint64', id: 1, rule: 'repeated', options: { packed: false } } } },
            LinkDetailsResponse: { fields: { accounts: { type: 'PlayerLinkDetails', id: 1, rule: 'repeated' } } },
            PlayerLinkDetails: { fields: { public_data: { type: 'AccountPublicData', id: 1 } } },
            AccountPublicData: { fields: { steamid: { type: 'fixed64', id: 1 }, persona_name: { type: 'string', id: 10 } } },
        } };

        let pbLib = null;
        let pbRoot = null;

        var pbInit = function () {
            if (!pbRoot) {
                const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
                const lib = (typeof protobuf === 'undefined') ? page.protobuf : protobuf;
                const long = (typeof Long === 'undefined') ? page.Long : Long;
                if (!lib) { throw new Error('protobufjs 未加载'); }
                if (!long) { throw new Error('long 未加载'); }
                lib.util.Long = long;
                lib.configure();
                pbLib = lib;
                pbRoot = lib.Root.fromJSON(schema);
            }
            return pbRoot;
        };

        var pbType = function (name) { return pbInit().lookupType(name); };

        var pbEncode = function (name, obj) { return pbType(name).encode(obj).finish(); };
        var pbDecode = function (name, bytes) {
            const Type = pbType(name);
            return Type.toObject(Type.decode(bytes), { longs: String, bytes: Array, defaults: false });
        };

        var um = async function (service, method, bytes) {
            const label = service + '/' + method;
            let url = '/um/' + label + '/';
            if (bytes && bytes.length) {
                pbInit();
                url += '?input_protobuf_encoded=' + encodeURIComponent(pbLib.util.base64.encode(bytes, 0, bytes.length));
            }
            const res = await fetch(url);
            if (res.status < 200 || res.status >= 300) { throw new Error(label + ' HTTP ' + res.status); }
            const eresult = res.headers.get('x-eresult');
            if (eresult && Number(eresult) !== 1) {
                const message = (res.headers.get('x-error_message') || '').trim();
                throw new Error(label + ' EResult ' + eresult + (message ? ': ' + message : ''));
            }
            return new Uint8Array(await res.arrayBuffer());
        };

        return { xhr, pbEncode, pbDecode, um };
    })();

    var scfn = (function () {
        const TWELVE_HOURS = 43200000;
        const THIRTY_MINUTES = 1800000;
        const FORCE_TTL = 300000;
        const STORE_HOME = 'https://store.steampowered.com/';

        let notifyOn = GM_getValue('scfn_notify', true);
        let wishlistOn = GM_getValue('scfn_wishlist', true);
        let recentOn = GM_getValue('scfn_recent', true);
        let menu = [];
        let menuShown = false;
        let cdRunning = false;

        var getMySteamid = function () {
            const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
            const match = location.pathname.match(/\/profiles\/(\d{17})/);
            const steamid = match ? match[1] : (page.g_rgProfileData?.steamid || page.g_steamID);
            if (!/^\d{17}$/.test(steamid)) { throw new Error('无法识别当前账号 SteamID'); }
            return String(steamid);
        };

        var getFamilyData = async function () {
            const json = util.pbDecode('FgForUserResponse', await util.um('FamilyGroups', 'GetFamilyGroupForUser', util.pbEncode('FgForUserRequest', { include_family_group_response: true })));
            const groupid = json.family_groupid || '';
            if (json.is_not_member_of_any_group || !groupid || groupid === '0') { throw new Error('当前账号未加入家庭组'); }
            const group = json.family_group || util.pbDecode('FgResponse', await util.um('FamilyGroups', 'GetFamilyGroup', util.pbEncode('FgRequest', { family_groupid: groupid })));
            return {
                family_groupid: groupid,
                members: (group.members || []).map((member) => ({ steamid: String(member.steamid || ''), cooldown: member.cooldown_seconds_remaining || 0 })).filter((member) => member.steamid),
            };
        };

        var getMembers = async function (members) {
            const ids = members.map((member) => member.steamid).filter((steamid) => /^\d{17}$/.test(String(steamid)));
            if (!ids.length) { return {}; }
            const json = util.pbDecode('LinkDetailsResponse', await util.um('Player', 'GetPlayerLinkDetails', util.pbEncode('LinkDetailsRequest', { steamids: ids })));
            const map = {};
            (json.accounts || []).forEach((account) => {
                const pub = account.public_data || {};
                if (pub.steamid) { map[String(pub.steamid)] = pub.persona_name || ''; }
            });
            return map;
        };

        var getGameList = async function (groupid) {
            const json = util.pbDecode('SharedAppsResponse', await util.um('FamilyGroups', 'GetSharedLibraryApps', util.pbEncode('SharedAppsRequest', { family_groupid: groupid, include_own: true })));
            return {
                owner_steamid: String(json.owner_steamid || ''),
                apps: (json.apps || []).filter((app) => app.appid && !app.exclude_reason).map((app) => ({
                    appid: app.appid,
                    name: app.name || '',
                    owner_steamids: (app.owner_steamids || []).map((steamid) => String(steamid)),
                    time: app.rt_time_acquired || 0,
                })),
            };
        };

        var getRecentlyPlayedGames = async function (steamid) {
            const json = util.pbDecode('OwnedGamesResponse', await util.um('Player', 'GetOwnedGames', util.pbEncode('OwnedGamesRequest', { steamid, include_appinfo: true, include_played_free_games: true })));
            return (json.games || []).filter((game) => game.playtime_2weeks > 0).sort((a, b) => b.playtime_2weeks - a.playtime_2weeks).map((game) => ({
                appid: game.appid || 0,
                name: game.name || '',
                img_icon_url: game.img_icon_url || '',
            }));
        };

        var getRecentBuyList = async function () {
            const family = await getFamilyData();
            const members = await getMembers(family.members);
            const library = await getGameList(family.family_groupid);
            return library.apps
                .filter((app) => !app.owner_steamids.includes(library.owner_steamid))
                .map((app) => ({ appid: app.appid, name: app.name, time: app.time, owners: app.owner_steamids.map((steamid) => members[steamid] || steamid) }))
                .sort((a, b) => b.time - a.time);
        };

        var getFriendsData = async function () {
            const key = GM_getValue('scfn_apikey', '');
            if (!key) { throw new Error('未设置 Steam Web API Key'); }
            const url = 'https://api.steampowered.com/ISteamUser/GetFriendList/v1/?key=' + encodeURIComponent(key) + '&steamid=' + getMySteamid() + '&relationship=friend';
            const ret = await util.xhr({ url, type: 'json' });
            if (ret.response.status !== 200) { throw new Error('HTTP ' + ret.response.status); }
            const data = typeof ret.body === 'string' ? JSON.parse(ret.body) : ret.body;
            return Object.fromEntries(((data?.friendslist?.friends) || []).map((friend) => [friend.steamid, friend.friend_since]));
        };

        var getFriends = async function () {
            let friends;
            try {
                friends = await getFriendsData();
            } catch (err) {
                console.warn('[scfn] 读取好友列表失败：', (err?.message || err), '（菜单「设置好友 API Key」）');
                return;
            }
            document.querySelectorAll('#friends_list div.friend_block_v2').forEach((node) => {
                const since = friends[node.dataset.steamid];
                const target = node.querySelector('span.friend_small_text') || node.querySelector('.friend_block_content');
                if (!since || !target || target.querySelector('.scfn-friend-since')) { return; }
                if (target.childElementCount > 0) { target.appendChild(document.createElement('br')); }
                const time = new Date(since * 1000);
                const span = document.createElement('span');
                span.className = 'scfn-friend-since';
                span.textContent = '于 ' + time.getFullYear() + ' 年 ' + (time.getMonth() + 1) + ' 月 ' + time.getDate() + ' 日 成为好友';
                target.appendChild(span);
                if (target.childElementCount === 1) { target.appendChild(document.createElement('br')); }
            });
        };

        var friendSince = function () {
            setTimeout(() => {
                GM_addStyle('.friend_block_v2 {height: auto !important} .friend_block_v2.in-game .friend_block_content, #friends_broadcast_moderator .friend_broadcast_moderator_v2 .friend_broadcast_moderator_content, #friends_blocked .friend_block_v2 .friend_block_content {margin-top: 0} .friend_block_v2 .friend_block_content {margin: 0;} .friend_block_v2 .friend_game_link {line-height: inherit;} .player_nickname_hint {line-height: 0}');
                getFriends();
            }, 5000);
        };

        var secondsDisplay = function (total) {
            if (total <= 0) { return '无冷却时间'; }
            const days = Math.floor(total / 86400);
            const hours = Math.floor(total / 3600) % 24;
            const minutes = Math.floor(total / 60) % 60;
            if (total < 3600) { return '冷却时间：' + (minutes ? minutes + ' 分钟 ' + total % 60 + ' 秒 ' : ''); }
            return '冷却时间：' + (days ? days + ' 天 ' : '') + (hours ? hours + ' 小时 ' : '');
        };

        var buildRecentGames = function (games) {
            const box = document.createElement('div');
            box.style.cssText = 'font-size: 14px; line-height: 24px; color: gray;';
            box.textContent = '最近游玩：';
            games.forEach((game) => {
                const link = document.createElement('a');
                link.className = 'scfn-recent';
                link.style.cssText = 'font-size: 14px; line-height: 24px; color: darkgray; display: block;';
                link.href = 'https://store.steampowered.com/app/' + game.appid;
                link.target = '_blank';
                const icon = document.createElement('img');
                icon.src = 'https://media.steampowered.com/steamcommunity/public/images/apps/' + game.appid + '/' + game.img_icon_url + '.jpg';
                icon.style.cssText = 'width: 24px; height: 24px;';
                icon.alt = game.name;
                link.append(icon, ' ' + game.name);
                box.appendChild(link);
            });
            return box;
        };

        var displayCoolDown = async function () {
            if (cdRunning) { return; }
            cdRunning = true;
            try {
                const now = Date.now();
                const currentTime = Math.floor(now / 1000);
                const family = await getFamilyData();
                const members = await getMembers(family.members);
                const cdData = {};
                family.members.forEach((member) => {
                    const name = members[member.steamid] || member.steamid;
                    cdData[name] = { steamid: member.steamid, cooldown: member.cooldown ? currentTime + member.cooldown : 0 };
                });
                GM_setValue('cddata', cdData);
                GM_setValue('cdtime', now);
                for (const node of document.querySelectorAll('div[role=button]:has(div.avatarHolder)')) {
                    const nameNode = node.querySelector('div.Large ~ div > div:first-child > div');
                    const name = nameNode && nameNode.childNodes[0] ? nameNode.childNodes[0].nodeValue.trim() : '';
                    const holder = node.querySelector('div.avatarHolder ~ div');
                    if (!name || !holder || !cdData[name] || holder.querySelector('div.scfn-cd')) { continue; }
                    const cd = document.createElement('div');
                    cd.className = 'scfn-cd';
                    cd.style.cssText = 'font-size: 14px; color: darkgray';
                    cd.textContent = secondsDisplay(cdData[name].cooldown - currentTime);
                    holder.appendChild(cd);
                    if (!recentOn) { continue; }
                    const games = await getRecentlyPlayedGames(cdData[name].steamid);
                    if (games.length) { holder.appendChild(buildRecentGames(games)); }
                }
            } finally {
                cdRunning = false;
            }
        };

        var coolDown = function () {
            const target = document.querySelector('div[data-featuretarget="family-management"]');
            if (!target) { return; }
            new MutationObserver(() => {
                if (!target.querySelector('div.avatarHolder')) { return; }
                setTimeout(() => {
                    displayCoolDown().catch((err) => console.warn('[scfn] 读取冷却数据失败：', (err?.message || err)));
                }, 500);
            }).observe(target, { childList: true, subtree: true });
        };

        var flushPending = function (extra) {
            const pending = (GM_getValue('scfn_pending') || []).concat(extra || []);
            if (!pending.length) { return; }
            GM_setValue('scfn_pending', []);
            pending.slice(0, 5).forEach((game) => GM_notification({
                text: '义父：' + game.owners.join(','),
                title: '赛博家庭新增：' + game.name,
                url: 'https://store.steampowered.com/app/' + game.appid + '/',
                timeout: 10000,
            }));
        };

        var notify = async function (force) {
            if (location.host !== 'store.steampowered.com') { return; }
            const now = Date.now();
            const lastcheck = GM_getValue('time') || 0;
            const lastrun = GM_getValue('lastrun') || 0;
            if ((GM_getValue('scfn_force') || 0) > now - FORCE_TTL) { force = true; }
            if (!force && (lastcheck >= now - TWELVE_HOURS || lastrun >= now - THIRTY_MINUTES)) { return; }
            GM_setValue('lastrun', now);
            let newList;
            try {
                newList = await getRecentBuyList();
            } catch (err) {
                console.warn('[scfn] 获取家庭数据失败：', (err?.message || err));
                GM_setValue('lastrun', now - THIRTY_MINUTES + 300000);
                return;
            }
            const known = new Set((GM_getValue('list') || []).map((game) => game.appid));
            const fresh = newList.filter((game) => !known.has(game.appid));
            if (fresh.length) {
                GM_setValue('time', now);
                GM_setValue('list', newList);
                flushPending(fresh);
                return;
            }
            GM_setValue('time', now - 59400000);
            if (force) { GM_notification({ text: '没有新增游戏', title: '赛博家庭', timeout: 5000 }); }
        };

        var updateWishlist = function () {
            const owned = new Set((GM_getValue('list') || []).map((game) => game.appid));
            const gameList = document.querySelector('div.Panel > div.Panel > div:has(div[data-index])');
            if (!gameList) { return; }
            gameList.querySelectorAll('div[data-index] div.Panel').forEach((node) => {
                const link = node.querySelector("a[href*='/app/']");
                if (!link) { return; }
                const appid = Number((link.href.match(/app\/(\d+)/) || [])[1]);
                if (owned.has(appid)) { node.setAttribute('data-scfn-owned', ''); }
                else { node.removeAttribute('data-scfn-owned'); }
            });
        };

        var wishlist = function () {
            setTimeout(() => {
                if (unsafeWindow.SSR && unsafeWindow.SSR.reactRoot && unsafeWindow.SSR.reactRoot._internalRoot) { initWishlist(); } else { wishlist(); }
            }, 200);
        };

        var initWishlist = function () {
            GM_addStyle('[data-scfn-owned] { background: linear-gradient(to right, #47bfff 5%, #1a44c2 60%) !important; }');
            const wishlistDiv = document.querySelector('section > div:last-child');
            new MutationObserver(() => { updateWishlist(); }).observe(wishlistDiv, { childList: true, subtree: true, characterData: true });
        };

        var menuItem = function (label, handler) {
            menu.push(GM_registerMenuCommand(label, handler));
        };

        var registerMenu = function () {
            menu.forEach((id) => GM_unregisterMenuCommand(id));
            menu = [];
            menuItem(menuShown ? '隐藏菜单' : '显示菜单', () => {
                menuShown = !menuShown;
                registerMenu();
            });
            if (!menuShown) { return; }
            menuItem(notifyOn ? '禁用通知' : '启用通知', () => {
                notifyOn = !notifyOn;
                GM_setValue('scfn_notify', notifyOn);
                registerMenu();
            });
            menuItem(wishlistOn ? '禁用愿望单高亮' : '启用愿望单高亮', () => {
                wishlistOn = !wishlistOn;
                GM_setValue('scfn_wishlist', wishlistOn);
                registerMenu();
                location.reload();
            });
            menuItem(recentOn ? '禁用最近游玩' : '启用最近游玩', () => {
                recentOn = !recentOn;
                GM_setValue('scfn_recent', recentOn);
                registerMenu();
                location.reload();
            });
            menuItem('清除所有缓存', () => {
                if (!window.confirm('确定要清除所有缓存吗？不会修改禁用设置，但可能会重新通知。')) { return; }
                ['cdtime', 'cddata', 'time', 'list', 'lastrun'].forEach((key) => GM_deleteValue(key));
                location.reload();
            });
            menuItem('立即检查', () => {
                GM_setValue('scfn_force', Date.now());
                notify(true);
                if (/(^|\.)(steampowered|steamcommunity)\.com$/.test(location.host)) { return; }
                GM_openInTab(STORE_HOME, { active: true });
            });
            menuItem('设置好友 API Key', () => {
                const key = window.prompt('Steam Web API Key（https://steamcommunity.com/dev/apikey）', GM_getValue('scfn_apikey', ''));
                if (key === null) { return; }
                GM_setValue('scfn_apikey', key.trim());
                getFriends();
            });
        };

        var run = function () {
            registerMenu();
            if (notifyOn) { flushPending(); }
            if (location.href.includes('store.steampowered.com/account/familymanagement')) { coolDown(); return; }
            if (location.href.includes('steamcommunity.com/') && location.href.includes('friends')) { friendSince(); return; }
            if (location.href.includes('store.steampowered.com/wishlist/')) {
                if (wishlistOn) { wishlist(); }
                return;
            }
            if (notifyOn) { notify(); }
        };

        return { run, getFamilyData, getRecentBuyList };
    })();

    scfn.run();
})();
