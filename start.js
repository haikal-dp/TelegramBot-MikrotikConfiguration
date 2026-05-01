require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const { RouterOSClient } = require('mikro-routeros');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
const BlackjackGame = require('./database/game/game_blackjack.js');


// 🔐 Konfigurasi
const BOT_PASSWORD = process.env.BOT_PASSWORD || 'admin123';
const QRIS_STRING = process.env.QRIS_STRING || '';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || '';

const sessions = new Map();
const pendingPayments = new Map();
const pppoeWizard = new Map();
const wifiPaymentWizard = new Map();
const voucherListWizard = new Map(); // Untuk menyimpan state voucher list

// 💰 Price list untuk customer
const customerPriceList = [
    { name: '10 Jam', price: 3000, profile: '10jam3000' },
    { name: '2 Hari', price: 6000, profile: '2-hari' },
    { name: '1 Minggu', price: 15000, profile: '1-minggu' },
    { name: '1 Bulan', price: 50000, profile: '1-bulan' }
];
const priceList = {
    '10jam3000': 3000, '2-hari': 6000, '1-minggu': 15000, '1-bulan': 50000, 'default': 1000,
    '2hari': 6000, '1minggu': 15000, '1bulan': 50000,
    '1jam': 1000, '2jam': 2000, '1hari': 5000
};
const wifiPriceList = {
    '10mbps': 150000,
    '20mbps': 200000,
    '40mbps': 350000
};
const DEPOSIT_FILE = path.join(__dirname, 'database', 'deposits.json');

function loadDeposits() {
    try {
        if (fs.existsSync(DEPOSIT_FILE)) {
            const data = fs.readFileSync(DEPOSIT_FILE, 'utf8');
            if (!data || data.trim() === '') return { deposits: {}, transactions: [], finance_history: [] };
            return JSON.parse(data);
        }
    } catch (err) {
        console.error('Error loading deposits:', err);
    }
    return { deposits: {}, transactions: [], finance_history: [] };
}
function saveDeposits(deposits) {
    try {
        fs.writeFileSync(DEPOSIT_FILE, JSON.stringify(deposits, null, 2));
    } catch (err) {
        console.error('Error saving deposits:', err);
    }
}
let depositData = loadDeposits();
let userDeposits = depositData.deposits || {};

function generateVoucher(length = 6) {
    const chars = '0123456789';
    let code = '';
    for (let i = 0; i < length; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
    return code;
}
function generateComment(profile) {
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = String(now.getFullYear()).slice(-2);
    return `vc-${profile}-${day}.${month}.${year}-TELEGRAM`;
}
function createMTClient() {
    return new RouterOSClient(process.env.MIKROTIK_HOST, parseInt(process.env.MIKROTIK_PORT) || 8728, 30000);
}
function formatBytes(bytes) {
    const num = parseInt(bytes) || 0;
    const gb = num / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = num / (1024 * 1024);
    if (mb >= 1) return `${mb.toFixed(2)} MB`;
    const kb = num / 1024;
    return `${kb.toFixed(2)} KB`;
}
function formatMbps(bitsPerSecond) {
    const num = parseInt(bitsPerSecond) || 0;
    const mbps = num / 1000000;
    if (mbps >= 1) return `${mbps.toFixed(2)} Mbps`;
    const kbps = num / 1000;
    return `${kbps.toFixed(2)} Kbps`;
}


async function getHotspotUsers(filter = {}) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        
        let query = '/ip/hotspot/user/print';
        const users = await client.runQuery(query);
        
        await client.close();
        
        return users.map(u => ({
            id: u['.id'],
            name: u.name || '',
            password: u.password || '',
            profile: u.profile || 'default',
            comment: u.comment || '',
            disabled: u.disabled === 'true' || u.disabled === true,
            limitUptime: u['limit-uptime'] || '0',
            bytesIn: u['bytes-in'] || '0',
            bytesOut: u['bytes-out'] || '0'
        })).filter(u => {
            // Filter comment yang tidak valid (abaikan comment seperti "apr/17/2026 23:5232 R")
            if (filter.onlyValidComments && !isValidVoucherComment(u.comment)) {
                return false;
            }
            if (filter.profile && u.profile !== filter.profile) return false;
            if (filter.comment && u.comment !== filter.comment) return false;
            if (filter.name && !u.name.toLowerCase().includes(filter.name.toLowerCase())) return false;
            return true;
        });
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getMikroTikStatus() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const resources = await client.runQuery('/system/resource/print');
        const resource = resources[0];
        
        // Get interface stats
        const interfaces = await client.runQuery('/interface/print');
        const ifaceStats = [];
        for (const iface of interfaces) {
            const name = iface.name;
            if (name.includes('ether1-isp') || name.includes('ppoe+hotspot')) {
                try {
                    const monitor = await client.runQuery('/interface/monitor-traffic', { interface: name, duration: '1' });
                    if (monitor && monitor.length > 0) {
                        ifaceStats.push({
                            name: name,
                            rxRate: monitor[0]['rx-bits-per-second'] || '0',
                            txRate: monitor[0]['tx-bits-per-second'] || '0'
                        });
                    }
                } catch (e) {}
            }
        }
        
        await client.close();
        return {
            cpu: resource['cpu-load'] || '0',
            memory: resource['free-memory'] || '0',
            totalMemory: resource['total-memory'] || '0',
            uptime: resource.uptime || 'unknown',
            version: resource.version || 'unknown',
            boardName: resource['board-name'] || 'unknown',
            temperature: resource.temperature || 'N/A',
            interfaces: ifaceStats
        };
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getOnlineUsers() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const activeUsers = await client.runQuery('/ip/hotspot/active/print');
        await client.close();
        return activeUsers.map(user => ({
            user: user.user || 'unknown',
            ip: user.address || 'unknown',
            mac: user['mac-address'] || 'unknown',
            uptime: user.uptime || 'unknown',
            bytesIn: user['bytes-in'] || '0',
            bytesOut: user['bytes-out'] || '0'
        }));
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getInterfaceStats() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const interfaces = await client.runQuery('/interface/print');
        const stats = [];
        for (const iface of interfaces) {
            const name = iface.name;
            if (name.includes('ether1-isp') || name.includes('ppoe+hotspot')) {
                try {
                    const monitor = await client.runQuery('/interface/monitor-traffic', { interface: name, duration: '1' });
                    if (monitor && monitor.length > 0) {
                        stats.push({
                            name: name,
                            rxRate: monitor[0]['rx-bits-per-second'] || '0',
                            txRate: monitor[0]['tx-bits-per-second'] || '0',
                            rxBytes: iface['rx-byte'] || '0',
                            txBytes: iface['tx-byte'] || '0'
                        });
                    }
                } catch (e) {}
            }
        }
        await client.close();
        return stats;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getQueueStats() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const queues = await client.runQuery('/queue/simple/print');
        const stats = [];
        for (const queue of queues) {
            const name = queue.name;
            if (name === '2_PPOE' || name === '3_VOUCHER') {
                stats.push({
                    name: name,
                    target: queue.target || '-',
                    maxLimit: queue['max-limit'] || '-',
                    rate: queue.rate || '0/0',
                    bytes: queue.bytes || '0/0'
                });
            }
        }
        await client.close();
        return stats;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getHotspotProfiles() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const profiles = await client.runQuery('/ip/hotspot/user/profile/print');
        await client.close();
        return profiles.map(p => p.name).filter(Boolean);
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getHotspotUsersByProfile(profile) {
    return getHotspotUsers({ profile, onlyValidComments: true }); // Hanya yang valid
}
async function getHotspotUsersByComment(comment) {
    // Jika comment tidak valid, return array kosong
    if (!isValidVoucherComment(comment)) {
        console.log(`[INFO] Comment "${comment}" tidak valid, diabaikan.`);
        return [];
    }
    return getHotspotUsers({ comment });
}
async function removeHotspotUsersByComment(comment) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        
        // Ambil semua user dengan comment tersebut
        const users = await client.runQuery('/ip/hotspot/user/print');
        const targetUsers = users.filter(u => u.comment === comment);
        
        if (targetUsers.length === 0) {
            await client.close();
            return { success: false, count: 0, message: 'Tidak ada user dengan comment tersebut' };
        }
        
        // Hapus satu per satu
        let deletedCount = 0;
        for (const user of targetUsers) {
            try {
                await client.runQuery('/ip/hotspot/user/remove', { '.id': user['.id'] });
                deletedCount++;
            } catch (e) {
                console.error(`Gagal hapus user ${user.name}:`, e.message);
            }
        }
        
        await client.close();
        return { success: true, count: deletedCount, total: targetUsers.length };
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getUniqueProfilesFromUsers() {
    const users = await getHotspotUsers({ onlyValidComments: true }); // Hanya ambil voucher dengan comment valid
    const profiles = [...new Set(users.map(u => u.profile))];
    return profiles.sort();
}
async function getCommentGroups(profile) {
    const users = await getHotspotUsersByProfile(profile);
    const groups = {};
    
    users.forEach(u => {
        const comment = u.comment || '(no comment)';
        
        // ABAIKAN comment yang tidak valid (seperti "apr/17/2026 23:5232 R")
        if (!isValidVoucherComment(comment)) {
            return; // Skip this user
        }
        
        if (!groups[comment]) {
            groups[comment] = 0;
        }
        groups[comment]++;
    });
    
    return Object.entries(groups)
        .map(([comment, count]) => ({ comment, count }))
        .sort((a, b) => b.count - a.count); // Sort by count desc
}
async function createVoucher(profile, voucherCode) {
    const comment = generateComment(profile);
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        await client.runQuery('/ip/hotspot/user/add', {
            name: voucherCode, password: voucherCode, profile: profile, comment: comment
        });
        await client.close();
        return { user: voucherCode, pass: voucherCode, comment: comment };
    } catch (err) {
        if (client && typeof client.close === 'function') {
            try { await client.close(); } catch (e) {}
        }
        throw err;
    }
}
async function getPPPProfiles() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const profiles = await client.runQuery('/ppp/profile/print');
        await client.close();
        return profiles.map(p => p.name).filter(n => n && n !== 'default');
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getPPPSecrets(filter = {}) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const secrets = await client.runQuery('/ppp/secret/print');
        await client.close();
        return secrets.filter(s => {
            if (filter.name && !s.name.toLowerCase().includes(filter.name.toLowerCase())) return false;
            return true;
        }).map(s => ({
            id: s['.id'],
            name: s.name || '',
            password: s.password || '',
            profile: s.profile || '',
            service: s.service || 'any',
            localAddress: s['local-address'] || '',
            remoteAddress: s['remote-address'] || '',
            comment: s.comment || '',
            disabled: s.disabled === 'true' || s.disabled === true,
            limitBytesIn: s['limit-bytes-in'] || '0',
            limitBytesOut: s['limit-bytes-out'] || '0',
            lastLoggedOut: s['last-logged-out'] || '',
            lastCallerId: s['last-caller-id'] || ''
        }));
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getPPPSecretDetail(name) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        
        // Gunakan query dengan filter name untuk hasil lebih akurat
        const secrets = await client.runQuery('/ppp/secret/print');
        const secret = secrets.find(s => s.name === name);
        
        await client.close();
        
        if (!secret) {
            console.error(`[ERROR] Secret ${name} not found in MikroTik`);
            return null;
        }
        
        // Pastikan ID ada - gunakan .id dari MikroTik
        const secretId = secret['.id'];
        if (!secretId) {
            console.error(`[ERROR] Secret ${name} found but has no .id!`);
            return null;
        }
        
        // Return dengan format yang konsisten dan lengkap
        return {
            id: secretId,                    // ID untuk edit/remove
            name: secret.name || '',
            password: secret.password || '',
            profile: secret.profile || '',
            service: secret.service || 'any',
            localAddress: secret['local-address'] || '',
            remoteAddress: secret['remote-address'] || '',
            comment: secret.comment || '',
            disabled: secret.disabled === 'true' || secret.disabled === true,
            limitBytesIn: secret['limit-bytes-in'] || '0',
            limitBytesOut: secret['limit-bytes-out'] || '0',
            lastLoggedOut: secret['last-logged-out'] || '',
            lastCallerId: secret['last-caller-id'] || ''
        };
        
    } catch (err) {
        try { await client.close(); } catch (e) {}
        console.error(`[ERROR] getPPPSecretDetail failed:`, err.message);
        return null;
    }
}
async function getPPPActiveSessions() {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const sessions = await client.runQuery('/ppp/active/print');
        
        // Get queue stats for traffic info
        const queues = await client.runQuery('/queue/simple/print');
        
        const result = sessions.map(s => {
            const queue = queues.find(q => q.name === s.name || q.target?.includes(s.address));
            return {
                id: s['.id'],
                name: s.name || '',
                service: s.service || '',
                callerID: s['caller-id'] || '',
                address: s.address || '',
                uptime: s.uptime || '',
                encoding: s.encoding || '',
                rxRate: queue ? queue['rx-bits-per-second'] || '0' : '0',
                txRate: queue ? queue['tx-bits-per-second'] || '0' : '0'
            };
        });
        
        await client.close();
        return result;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getPPPSchedulers(secretName = null) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const scheds = await client.runQuery('/system/scheduler/print');
        await client.close();
        return scheds.filter(s => {
            if (secretName) return s.name === secretName;
            return s['on-event'] && (s['on-event'].includes('/ppp') || s['on-event'].includes('ppp secret'));
        }).map(s => ({
            id: s['.id'],
            name: s.name || '',
            startDate: s['start-date'] || '',
            startTime: s['start-time'] || '',
            interval: s.interval || '',
            onEvent: s['on-event'] || '',
            disabled: s.disabled === 'true' || s.disabled === true,
            runCount: s['run-count'] || '0',
            nextRun: s['next-run'] || '',
            owner: s.owner || '',
            policy: s.policy || ''
        }));
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function getPPPUsageStats(secretName) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const queues = await client.runQuery('/queue/simple/print');
        const userQueue = queues.find(q => q.name === secretName || q.target?.includes(secretName));
        await client.close();
        return {
            bytesIn: userQueue ? userQueue['bytes-in'] || '0' : '0',
            bytesOut: userQueue ? userQueue['bytes-out'] || '0' : '0',
            rate: userQueue ? userQueue.rate || '0/0' : '0/0'
        };
    } catch (err) {
        await client.close().catch(() => {});
        return { bytesIn: '0', bytesOut: '0', rate: '0/0' };
    }
}
async function addPPPSecret(data) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const params = {
            name: data.name,
            password: data.password,
            service: data.service || 'any',
            profile: data.profile || 'default'
        };
        if (data.localAddress) params['local-address'] = data.localAddress;
        if (data.remoteAddress) params['remote-address'] = data.remoteAddress;
        if (data.comment) params.comment = data.comment;
        await client.runQuery('/ppp/secret/add', params);
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function editPPPSecret(id, data) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        
        const params = { '.id': id };
        
        // Mapping field names yang benar untuk MikroTik API
        if (data.password !== undefined) params.password = data.password;
        if (data.profile !== undefined) params.profile = data.profile;
        if (data.service !== undefined) params.service = data.service;
        if (data['local-address'] !== undefined) params['local-address'] = data['local-address'];
        if (data['remote-address'] !== undefined) params['remote-address'] = data['remote-address'];
        if (data.comment !== undefined) params.comment = data.comment;
        if (data.disabled !== undefined) params.disabled = data.disabled ? 'yes' : 'no';
        
        console.log(`[DEBUG] editPPPSecret: ID=${id}, params=`, JSON.stringify(params));
        
        await client.runQuery('/ppp/secret/set', params);
        await client.close();
        return true;
    } catch (err) {
        try { await client.close(); } catch (e) {}
        throw err;
    }
}
async function removePPPSecret(id) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        await client.runQuery('/ppp/secret/remove', { '.id': id });
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function disconnectPPPActive(name) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const actives = await client.runQuery('/ppp/active/print');
        const active = actives.find(a => a.name === name);
        if (active) {
            await client.runQuery('/ppp/active/remove', { '.id': active['.id'] });
        }
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function removeScheduler(id) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        await client.runQuery('/system/scheduler/remove', { '.id': id });
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function setSchedulerDisabled(id, disabled) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        await client.runQuery('/system/scheduler/set', { '.id': id, disabled: disabled ? 'yes' : 'no' });
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
function parseValidityToSeconds(str) {
    if (!str || str === '0') return 0;
    let total = 0;
    const regex = /(\d+)([wdhm])/gi;
    let match;
    while ((match = regex.exec(str)) !== null) {
        const val = parseInt(match[1]);
        const unit = match[2].toLowerCase();
        if (unit === 'w') total += val * 7 * 24 * 3600;
        else if (unit === 'd') total += val * 24 * 3600;
        else if (unit === 'h') total += val * 3600;
        else if (unit === 'm') total += val * 60;
    }
    return total;
}
function secondsToInterval(sec) {
    const days = Math.floor(sec / 86400);
    const rem = sec % 86400;
    const hh = String(Math.floor(rem / 3600)).padStart(2, '0');
    const mm = String(Math.floor((rem % 3600) / 60)).padStart(2, '0');
    const ss = String(rem % 60).padStart(2, '0');
    if (days > 0) return `${days}d ${hh}:${mm}:${ss}`;
    return `${hh}:${mm}:${ss}`;
}

function calcEndDate(startDate, validitySec) {
    let d;
    if (startDate.includes('-')) {
        d = new Date(startDate);
    } else {
        d = new Date(startDate);
    }
    d.setSeconds(d.getSeconds() + validitySec);
    return d;
}

function formatDateMT(date) {
    const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const m = months[date.getMonth()];
    const d = String(date.getDate()).padStart(2, '0');
    const y = date.getFullYear();
    return `${m}/${d}/${y}`;
}

function formatDateDisplay(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function buildSchedulerOnEvent(secretName, mainProfile, fupProfile, gracePeriod) {
    const isGraceZero = !gracePeriod || gracePeriod === '0';
    const graceInterval = isGraceZero ? '1m' : gracePeriod;
    return `:put (",${mainProfile},${fupProfile},${graceInterval}");` +
        `/ppp secret set [find where name="${secretName}"] profile=${fupProfile} comment=expired ;` +
        ` /ppp active remove [find where name="${secretName}"];` +
        ` /sys sch set [find where name="${secretName}"] interval=${graceInterval} on-event={` +
            `:put (",${mainProfile},${fupProfile},${graceInterval}");` +
            ` /ppp secret set [find where name="${secretName}"] disabled=yes ;` +
            ` /sys sch set [find where name="${secretName}"] disabled=yes;` +
            ` :delay 15s;` +
            ` /ppp active remove [find where name="${secretName}"];` +
        `}`;
}

async function addPPPSecretWithScheduler(data) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const secretParams = {
            name: data.name,
            password: data.password,
            service: data.service || 'any',
            profile: data.mainProfile
        };
        if (data.localAddress && data.localAddress !== '0') secretParams['local-address'] = data.localAddress;
        if (data.remoteAddress && data.remoteAddress !== '0') secretParams['remote-address'] = data.remoteAddress;
        secretParams.comment = data.comment || data.mainProfile;
        await client.runQuery('/ppp/secret/add', secretParams);

        const validitySec = parseValidityToSeconds(data.validity);
        if (validitySec > 0) {
            let startDate = data.startDate || formatDateDisplay(new Date());
            let startDateObj = new Date(startDate.includes('-') ? startDate + 'T00:00:00' : startDate);
            const intervalStr = secondsToInterval(validitySec);
            const onEvent = buildSchedulerOnEvent(data.name, data.mainProfile, data.fupProfile || data.mainProfile, data.gracePeriod);
            await client.runQuery('/system/scheduler/add', {
                name: data.name,
                'start-date': formatDateMT(startDateObj),
                'start-time': '00:00:00',
                interval: intervalStr,
                'on-event': onEvent,
                policy: 'ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon',
                disabled: 'no'
            });
        }
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}

async function renewPPPSecret(secretName, mainProfile, validity, startDate, fupProfile, gracePeriod) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const secrets = await client.runQuery('/ppp/secret/print');
        const secret = secrets.find(s => s.name === secretName);
        if (!secret) throw new Error(`Secret "${secretName}" tidak ditemukan`);
        await client.runQuery('/ppp/secret/set', {
            '.id': secret['.id'],
            profile: mainProfile,
            comment: mainProfile,
            disabled: 'no'
        });
        const actives = await client.runQuery('/ppp/active/print');
        const act = actives.find(a => a.name === secretName);
        if (act) {
            await client.runQuery('/ppp/active/remove', { '.id': act['.id'] });
        }
        const scheds = await client.runQuery('/system/scheduler/print');
        const sched = scheds.find(s => s.name === secretName);
        const validitySec = parseValidityToSeconds(validity);
        if (validitySec > 0) {
            let startDateObj = new Date(startDate.includes('-') ? startDate + 'T00:00:00' : startDate);
            const intervalStr = secondsToInterval(validitySec);
            const onEvent = buildSchedulerOnEvent(secretName, mainProfile, fupProfile || mainProfile, gracePeriod);
            if (sched) {
                await client.runQuery('/system/scheduler/set', {
                    '.id': sched['.id'],
                    'start-date': formatDateMT(startDateObj),
                    'start-time': '00:00:00',
                    interval: intervalStr,
                    'on-event': onEvent,
                    disabled: 'no'
                });
            } else {
                await client.runQuery('/system/scheduler/add', {
                    name: secretName,
                    'start-date': formatDateMT(startDateObj),
                    'start-time': '00:00:00',
                    interval: intervalStr,
                    'on-event': onEvent,
                    policy: 'ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon',
                    disabled: 'no'
                });
            }
        }
        await client.close();
        return true;
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}
async function extendScheduler(secretName, additionalDays = 30) {
    const client = createMTClient();
    try {
        await client.connect();
        await client.login(process.env.MIKROTIK_USER, process.env.MIKROTIK_PASS);
        const scheds = await client.runQuery('/system/scheduler/print');
        const sched = scheds.find(s => s.name === secretName);
        if (!sched) {
            await client.close();
            throw new Error('Scheduler tidak ditemukan');
        }
        const currentInterval = sched.interval || '0s';
        const currentSeconds = parseValidityToSeconds(currentInterval);
        const additionalSeconds = additionalDays * 24 * 3600;
        const newSeconds = currentSeconds + additionalSeconds;
        const newInterval = secondsToInterval(newSeconds);
        await client.runQuery('/system/scheduler/set', {
            '.id': sched['.id'],
            interval: newInterval
        });
        const startDate = sched['start-date'];
        const newEndDate = calcEndDate(startDate, newSeconds);
        await client.close();
        return {
            success: true,
            newInterval: newInterval,
            newEndDate: newEndDate
        };
    } catch (err) {
        await client.close().catch(() => {});
        throw err;
    }
}

// ============================================================
// 💰 PRICE CALCULATION
// ============================================================

function calculatePriceWithDiscount(profile, quantity) {
    const basePrice = priceList[profile] || 1000;
    if (profile === '10jam3000') {
        const pairs = Math.floor(quantity / 2);
        const remainder = quantity % 2;
        return (pairs * 5000) + (remainder * 3000);
    }
    return basePrice * quantity;
}
// ============================================================
// 💰 DEPOSIT & FINANCE FUNCTIONS  (TAMBAHAN BARU)
// ============================================================

function getUserBalance(userId) {
    return userDeposits[userId] || 0;
}

function addUserBalance(userId, amount, description = '') {
    userDeposits[userId] = (userDeposits[userId] || 0) + amount;
    depositData.deposits = userDeposits;
    
    // Add to finance history
    if (!depositData.finance_history) depositData.finance_history = [];
    depositData.finance_history.push({
        type: 'in',
        userId: userId,
        amount: amount,
        description: description || 'Top up saldo',
        timestamp: new Date().toISOString()
    });
    
    saveDeposits(depositData);
    return userDeposits[userId];
}
// ============================================================
// 🔔 NOTIFICATION FUNCTIONS  (TAMBAHAN BARU)
// ============================================================

async function notifyAdmin(message, options = {}) {
    if (!ADMIN_CHAT_ID) return false;
    try {
        await bot.sendMessage(ADMIN_CHAT_ID, message, { parse_mode: 'Markdown', ...options });
        return true;
    } catch (err) {
        console.error('Failed to notify admin:', err.message);
        return false;
    }
}

async function notifyLogin(ipAddress, userAgent) {
    const message = `🔐 *LOGIN WEB PANEL*\n\n` +
        `⏰ Waktu: ${new Date().toLocaleString('id-ID')}\n` +
        `🌐 IP Address: ${ipAddress}\n` +
        `💻 Browser: ${userAgent.substring(0, 50)}...`;
    return notifyAdmin(message);
}

async function notifyVoucherCreated(profile, quantity, totalPrice, createdBy = 'Web Panel') {
    const message = `🎫 *VOUCHER BARU DIBUAT*\n\n` +
        `📋 Profile: ${profile}\n` +
        `🔢 Jumlah: ${quantity}\n` +
        `💰 Total: Rp ${totalPrice.toLocaleString('id-ID')}\n` +
        `👤 Dibuat oleh: ${createdBy}\n` +
        `⏰ Waktu: ${new Date().toLocaleString('id-ID')}`;
    return notifyAdmin(message);
}

async function notifyTopUp(userId, amount, method = 'QRIS') {
    const message = `💰 *TOP UP SALDO*\n\n` +
        `👤 User ID: ${userId}\n` +
        `💵 Jumlah: Rp ${amount.toLocaleString('id-ID')}\n` +
        `💳 Metode: ${method}\n` +
        `⏰ Waktu: ${new Date().toLocaleString('id-ID')}`;
    return notifyAdmin(message);
}

async function notifyPayment(userId, amount, type, details = '') {
    const message = `💳 *PEMBAYARAN*\n\n` +
        `👤 User ID: ${userId}\n` +
        `💵 Jumlah: Rp ${amount.toLocaleString('id-ID')}\n` +
        `📦 Jenis: ${type}\n` +
        `📝 Detail: ${details}\n` +
        `⏰ Waktu: ${new Date().toLocaleString('id-ID')}`;
    return notifyAdmin(message);
}

async function notifyPPPRenew(secretName, days, price) {
    const message = `🔄 *PPPoE RENEW*\n\n` +
        `👤 Secret: ${secretName}\n` +
        `📅 Perpanjang: ${days} hari\n` +
        `💰 Harga: Rp ${price.toLocaleString('id-ID')}\n` +
        `⏰ Waktu: ${new Date().toLocaleString('id-ID')}`;
    return notifyAdmin(message);
}
function deductUserBalance(userId, amount, description = '') {
    const current = userDeposits[userId] || 0;
    if (current < amount) return false;
    
    userDeposits[userId] = current - amount;
    depositData.deposits = userDeposits;
    
    // Add to finance history
    if (!depositData.finance_history) depositData.finance_history = [];
    depositData.finance_history.push({
        type: 'out',
        userId: userId,
        amount: amount,
        description: description || 'Pembayaran',
        timestamp: new Date().toISOString()
    });
    
    saveDeposits(depositData);
    return userDeposits[userId];
}

function getFinanceSummary() {
    if (!depositData.finance_history) depositData.finance_history = [];
    
    const history = depositData.finance_history;
    const totalIn = history.filter(h => h.type === 'in').reduce((sum, h) => sum + h.amount, 0);
    const totalOut = history.filter(h => h.type === 'out').reduce((sum, h) => sum + h.amount, 0);
    
    // Calculate total user deposits
    const totalUserDeposits = Object.values(userDeposits).reduce((sum, amount) => sum + amount, 0);
    
    return {
        totalIn,
        totalOut,
        totalUserDeposits,
        transactionCount: history.length,
        recentTransactions: history.slice(-20).reverse()
    };
}

function getAllUsersWithBalance() {
    return Object.entries(userDeposits)
        .filter(([id, amount]) => amount > 0)
        .map(([id, amount]) => ({ userId: id, balance: amount }));
}


function calculatePrice(profile, quantity) {
    let price = priceList[profile] || 0;
    if (!price) {
        const lower = profile.toLowerCase();
        for (const [k, v] of Object.entries(priceList)) {
            if (k.toLowerCase() === lower || lower.includes(k.toLowerCase())) {
                price = v; break;
            }
        }
    }
    return (price || 1000) * quantity;
}

// ============================================================
// 🔐 AUTH
// ============================================================
const isAuth = (id) => sessions.has(id);
const isAdmin = (id) => String(id) === String(ADMIN_CHAT_ID);
const auth = (id) => { sessions.set(id, Date.now()); console.log(`[${new Date().toISOString()}] 🔐 User ${id} login`); };

// ============================================================
// ⌨️ KEYBOARDS
// ============================================================

const qrisInfoText = `\n\n─────────────────\n💳 *PEMBAYARAN MANUAL:*\nDana: \`085172207018\`\nA/N: Ervita Jini Sintia\n─────────────────`;

const customerMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '💳 Beli Voucher', callback_data: 'menu_buy' }],
            [{ text: '🎮 GAME', callback_data: 'menu_game' }],  // <-- TAMBAH INI
            [{ text: '💰 Cek Saldo', callback_data: 'menu_deposit_check' }],
            [{ text: '💵 Top Up Saldo', callback_data: 'menu_deposit_topup' }],
            [{ text: '📶 Bayar Wifi', callback_data: 'menu_pay_wifi' }],
            [{ text: '❓ Bantuan', callback_data: 'menu_help_customer' }]
        ]
    }
};

// Admin Main Menu - TAMBAH GAME
const mainMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '🎫 Buat Voucher', callback_data: 'menu_vc' }, { text: '📋 Voucher List', callback_data: 'menu_voucher_list' }],
            [{ text: '🌐 PPPoE Secret', callback_data: 'menu_pppoe' }, { text: '👥 PPPoE Online', callback_data: 'menu_ppp_active' }],
            [{ text: '📡 Status Router', callback_data: 'menu_status' }, { text: '👥 Hotspot Online', callback_data: 'menu_online' }],
            [{ text: '📊 Traffic', callback_data: 'menu_traffic' }, { text: '🎮 GAME', callback_data: 'menu_game' }],  // <-- TAMBAH INI
            [{ text: '💰 Global Keuangan', callback_data: 'menu_global_finance' }],
            [{ text: '❓ Bantuan', callback_data: 'menu_help' }]
        ]
    }
};


// Price list untuk beli voucher (customer)
const priceListKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '⏰ 10 Jam - Rp 3.000', callback_data: 'buy_10jam3000' }],
            [{ text: '📅 2 Hari - Rp 6.000', callback_data: 'buy_2-hari' }],
            [{ text: '📆 1 Minggu - Rp 15.000', callback_data: 'buy_1-minggu' }],
            [{ text: '🗓️ 1 Bulan - Rp 50.000', callback_data: 'buy_1-bulan' }],
            [{ text: '🔙 Kembali', callback_data: 'back_customer' }]
        ]
    }
};

// Admin Buat Voucher
const adminVoucherMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '⏰ 10 Jam', callback_data: 'adminvc_10jam3000' }],
            [{ text: '📅 2 Hari', callback_data: 'adminvc_2-hari' }],
            [{ text: '📆 1 Minggu', callback_data: 'adminvc_1-minggu' }],
            [{ text: '🗓️ 1 Bulan', callback_data: 'adminvc_1-bulan' }],
            [{ text: '🔙 Kembali', callback_data: 'back_main' }]
        ]
    }
};

const pppoeMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '📋 Lihat Semua Secret', callback_data: 'ppp_list_0' }],
            [{ text: '➕ Tambah Secret Baru', callback_data: 'ppp_add_start' }],
            [{ text: '🔍 Cari Secret', callback_data: 'ppp_search' }],
            [{ text: '🔙 Kembali', callback_data: 'back_main' }]
        ]
    }
};
// Voucher List Menu Keyboard
const voucherListMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '📋 Lihat Semua Voucher', callback_data: 'voucher_list_all_0' }],
            [{ text: '📁 Filter by Profile', callback_data: 'voucher_filter_profile' }],
            [{ text: '🔙 Kembali', callback_data: 'back_main' }]
        ]
    }
};

// Length keyboard
const lengthKeyboard = (profile) => ({
    reply_markup: {
        inline_keyboard: [
            [{ text: '3', callback_data: `len_${profile}_3` }, { text: '4', callback_data: `len_${profile}_4` }, { text: '5', callback_data: `len_${profile}_5` }],
            [{ text: '6', callback_data: `len_${profile}_6` }, { text: '8', callback_data: `len_${profile}_8` }, { text: '10', callback_data: `len_${profile}_10` }],
            [{ text: '🔙 Kembali', callback_data: 'back_vc' }]
        ]
    }
});

// Quantity keyboard - TAMBAH CUSTOM
const quantityKeyboard = (profile, length) => ({
    reply_markup: {
        inline_keyboard: [
            [{ text: '1', callback_data: `qty_${profile}_${length}_1` }, { text: '5', callback_data: `qty_${profile}_${length}_5` }, { text: '10', callback_data: `qty_${profile}_${length}_10` }],
            [{ text: '20', callback_data: `qty_${profile}_${length}_20` }, { text: '50', callback_data: `qty_${profile}_${length}_50` }, { text: '100', callback_data: `qty_${profile}_${length}_100` }],
            [{ text: '⌨️ Custom', callback_data: `qty_custom_${profile}_${length}` }],
            [{ text: '🔙 Kembali', callback_data: `back_len_${profile}` }]
        ]
    }
});

const confirmKeyboard = (profile, length, quantity) => ({
    reply_markup: {
        inline_keyboard: [[
            { text: '✅ Ya, Buat', callback_data: `confirm_${profile}_${length}_${quantity}` },
            { text: '❌ Batal', callback_data: 'back_main' }
        ]]
    }
});

// Customer buy quantity keyboard - TAMBAH CUSTOM
const buyQuantityKeyboard = (profile) => {
    const basePrice = priceList[profile] || 1000;
    if (profile === '10jam3000') {
        return {
            reply_markup: {
                inline_keyboard: [
                    [{ text: `1x - Rp 3.000`, callback_data: `buyqty_${profile}_1` }, { text: `2x - Rp 5.000 (Hemat)`, callback_data: `buyqty_${profile}_2` }],
                    [{ text: `3x - Rp 8.000`, callback_data: `buyqty_${profile}_3` }, { text: `5x - Rp 13.000`, callback_data: `buyqty_${profile}_5` }],
                    [{ text: `10x - Rp 25.000`, callback_data: `buyqty_${profile}_10` }],
                    [{ text: '⌨️ Custom', callback_data: `buyqty_custom_${profile}` }],
                    [{ text: '🔙 Kembali', callback_data: 'menu_buy' }]
                ]
            }
        };
    }
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: `1x - Rp ${basePrice.toLocaleString('id-ID')}`, callback_data: `buyqty_${profile}_1` }, { text: `2x - Rp ${(basePrice*2).toLocaleString('id-ID')}`, callback_data: `buyqty_${profile}_2` }],
                [{ text: `5x - Rp ${(basePrice*5).toLocaleString('id-ID')}`, callback_data: `buyqty_${profile}_5` }, { text: `10x - Rp ${(basePrice*10).toLocaleString('id-ID')}`, callback_data: `buyqty_${profile}_10` }],
                [{ text: '⌨️ Custom', callback_data: `buyqty_custom_${profile}` }],
                [{ text: '🔙 Kembali', callback_data: 'menu_buy' }]
            ]
        }
    };
};

const depositKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: 'Rp 10.000', callback_data: 'deposit_10000' }, { text: 'Rp 25.000', callback_data: 'deposit_25000' }],
            [{ text: 'Rp 50.000', callback_data: 'deposit_50000' }, { text: 'Rp 100.000', callback_data: 'deposit_100000' }],
            [{ text: '🔙 Kembali', callback_data: 'back_customer' }]
        ]
    }
};

// ============================================================
// 🛠️ HELPER FUNCTIONS
// ============================================================

// HAPUS Download/Upload dari tampilan
function formatSecretInfo(s, sched, usage) {
    let text = `👤 *${s.name}*\n`;
    text += `🔑 Password: \`${s.password}\`\n`;
    text += `🛠️ Service: ${s.service}\n`;
    text += `📋 Profile: ${s.profile}\n`;
    text += `🏠 Local: ${s.localAddress || '-'}\n`;
    text += `📡 Remote: ${s.remoteAddress || '-'}\n`;
    text += `💬 Comment: ${s.comment || '-'}\n`;

    if (sched) {
        text += `\n📅 *SCHEDULER*\n`;
        text += `📆 Start Date: ${sched.startDate}\n`;
        text += `🔁 Interval: ${sched.interval}\n`;
        
        // Check if near expired (bold red if < 7 days)
        let nextRunText = sched.nextRun || '-';
        if (sched.nextRun) {
            const nextRun = new Date(sched.nextRun);
            const now = new Date();
            const diffDays = Math.ceil((nextRun - now) / (1000 * 60 * 60 * 24));
            if (diffDays <= 7 && diffDays > 0) {
                nextRunText = `*${sched.nextRun}* ⚠️ (tinggal ${diffDays} hari)`;
            } else if (diffDays <= 0) {
                nextRunText = `*${sched.nextRun}* 🔴 (SUDAH EXPIRED)`;
            }
        }
        
        text += `▶️ Next Run: ${nextRunText}\n`;
        text += `🔢 Run Count: ${sched.runCount}\n`;
        text += `⏸️ Sched Status: ${sched.disabled ? 'PAUSED' : 'ACTIVE'}\n`;
    } else {
        text += `\n📅 *SCHEDULER:* Tidak ada (NON Expired)\n`;
    }

    return text;
}

// Fungsi untuk menampilkan daftar akun wifi customer dengan pagination
async function showWifiAccountList(chatId, page = 0, msgId = null) {
    const wiz = wifiPaymentWizard.get(chatId);
    if (!wiz || !wiz.secrets) return;
    
    const PAGE_SIZE = 10;
    const secrets = wiz.secrets;
    const total = secrets.length;
    const start = page * PAGE_SIZE;
    const slice = secrets.slice(start, start + PAGE_SIZE);
    
    const buttons = [];
    
    // Ambil scheduler untuk setiap secret
    for (const s of slice) {
        const scheds = await getPPPSchedulers(s.name);
        const sched = scheds.length > 0 ? scheds[0] : null;
        let warningIcon = '';
        
        if (sched && sched.nextRun) {
            const nextRun = new Date(sched.nextRun);
            const now = new Date();
            const diffDays = Math.ceil((nextRun - now) / (1000 * 60 * 60 * 24));
            if (diffDays <= 7 && diffDays > 0) {
                warningIcon = ' ⚠️';
            }
        }
        
        buttons.push([{ text: `${s.name}${warningIcon}`, callback_data: `wifi_select_${s.name}` }]);
    }
    
    // Tombol navigasi
    const nav = [];
    if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `wifi_page_${page - 1}` });
    if (start + PAGE_SIZE < total) nav.push({ text: '▶️ Next', callback_data: `wifi_page_${page + 1}` });
    if (nav.length > 0) buttons.push(nav);
    
    buttons.push([{ text: '🔍 Cari Lainnya', callback_data: 'wifi_search' }]);
    buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_pay_wifi' }]);
    
    const headerText = `📋 *PILIH AKUN WIFI* (${total} total, hal ${page + 1}/${Math.ceil(total/PAGE_SIZE)})\n\n⚠️ = Kadaluarsa < 7 hari`;
    
    if (msgId) {
        await bot.editMessageText(headerText, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: buttons }
        });
    } else {
        await bot.sendMessage(chatId, headerText, {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: buttons }
        });
    }
}

// Fungsi untuk menampilkan Global Keuangan
async function showGlobalFinance(chatId, msgId = null) {
    const deposits = userDeposits;
    const entries = Object.entries(deposits).filter(([id, amount]) => amount > 0);
    
    if (entries.length === 0) {
        const text = '💰 *GLOBAL KEUANGAN*\n\nBelum ada user dengan saldo.';
        if (msgId) {
            await bot.editMessageText(text, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] }
            });
        } else {
            await bot.sendMessage(chatId, text, {
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] }
            });
        }
        return;
    }
    
    // Hitung total
    const totalSaldo = entries.reduce((sum, [id, amount]) => sum + amount, 0);
    
    // Buat tombol untuk setiap user (max 20 per halaman)
    const buttons = entries.slice(0, 20).map(([userId, amount]) => {
        return [{ text: `${userId}: Rp ${amount.toLocaleString('id-ID')}`, callback_data: `global_user_${userId}` }];
    });
    
    buttons.push([{ text: '🔙 Kembali', callback_data: 'back_main' }]);
    
    const text = `💰 *GLOBAL KEUANGAN*\n\n` +
        `📊 Total User: ${entries.length}\n` +
        `💵 Total Saldo: Rp ${totalSaldo.toLocaleString('id-ID')}\n\n` +
        `Pilih user untuk kelola saldo:`;
    
    if (msgId) {
        await bot.editMessageText(text, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: buttons }
        });
    } else {
        await bot.sendMessage(chatId, text, {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: buttons }
        });
    }
}
// ============================================================
// 📋 VOUCHER LIST HELPER FUNCTIONS
// ============================================================

async function showVoucherListByComment(chatId, profile, comment, page = 0, msgId = null) {
    const PAGE_SIZE = 20;
    
    try {
        const users = await getHotspotUsersByComment(comment);
        const total = users.length;
        const start = page * PAGE_SIZE;
        const slice = users.slice(start, start + PAGE_SIZE);
        
        // Format output copy-friendly
        let text = `📋 *DETAIL LIST*\n\n`;
        text += `Profile: ${profile}\n`;
        text += `Comment: ${comment}\n`;
        text += `Total: ${total} voucher\n\n`;
        
        slice.forEach((u, i) => {
            text += `${start + i + 1}. ${u.name}\n`;
        });
        
        // Pagination buttons
        const buttons = [];
        const nav = [];
        if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `voucher_comment_page_${page - 1}` });
        if (start + PAGE_SIZE < total) nav.push({ text: '▶️ Next', callback_data: `voucher_comment_page_${page + 1}` });
        if (nav.length > 0) buttons.push(nav);
        
        // Tombol Remove
        buttons.push([{ text: '🗑️ Remove by Comment', callback_data: `voucher_remove_confirm_${profile}_${encodeURIComponent(comment)}` }]);
        buttons.push([{ text: '🔙 Kembali ke Group', callback_data: `voucher_profile_${profile}` }]);
        
        if (msgId) {
            await bot.editMessageText(text, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: buttons }
            });
        } else {
            await bot.sendMessage(chatId, text, {
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: buttons }
            });
        }
        
    } catch (err) {
        const errorMsg = `❌ Error: ${err.message}`;
        if (msgId) {
            await bot.editMessageText(errorMsg, {
                chat_id: chatId,
                message_id: msgId,
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
            });
        } else {
            await bot.sendMessage(chatId, errorMsg, {
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
            });
        }
    }
}

// ============================================================
// 🚀 COMMAND HANDLERS
// ============================================================

bot.onText(/^\/start$/, (msg) => {
    const chatId = msg.chat.id;
    const username = msg.from.username || 'no_username';
    const firstName = msg.from.first_name || 'User';
    console.log(`[${new Date().toISOString()}] 📩 /start dari ${chatId} (@${username})`);

    if (isAdmin(chatId) && isAuth(chatId)) {
        bot.sendMessage(chatId, `🔥 BOT ADMIN MIKROTIK\n\nPilih menu:`, mainMenuKeyboard);
        return;
    }
    if (isAdmin(chatId)) {
        bot.sendMessage(chatId, '🔐 Selamat datang Admin!\nSilahkan masukkan password:');
        return;
    }

    let welcomeText = `👋 Selamat datang *${firstName}*!\n\n`;
    welcomeText += `💳 *DAFTAR HARGA VOUCHER WIFI*\n\n`;
    welcomeText += `⏰ 10 Jam - Rp 3.000 (Promo 2x Rp 5.000)\n`;
    welcomeText += `📅 2 Hari - Rp 6.000\n`;
    welcomeText += `📆 1 Minggu - Rp 15.000\n`;
    welcomeText += `🗓️ 1 Bulan - Rp 50.000\n\n`;
    welcomeText += `💰 Saldo Anda: Rp ${(userDeposits[chatId] || 0).toLocaleString('id-ID')}\n\n`;
    welcomeText += `Silahkan pilih menu:`;
    bot.sendMessage(chatId, welcomeText, { parse_mode: 'Markdown', ...customerMenuKeyboard });
});

bot.onText(/^\/menu$/, (msg) => {
    const chatId = msg.chat.id;
    if (isAdmin(chatId) && isAuth(chatId)) {
        bot.sendMessage(chatId, `🔥 BOT ADMIN MIKROTIK\n\nPilih menu:`, mainMenuKeyboard);
    } else if (isAdmin(chatId)) {
        bot.sendMessage(chatId, '🔐 Silahkan login dulu dengan mengirim password.');
    } else {
        const deposit = userDeposits[chatId] || 0;
        let text = `💳 DAFTAR HARGA VOUCHER WIFI\n\n⏰ 10 Jam - Rp 3.000 (Promo 2x Rp 5.000)\n📅 2 Hari - Rp 6.000\n📆 1 Minggu - Rp 15.000\n🗓️ 1 Bulan - Rp 50.000\n\n💰 Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}\n\nSilahkan pilih menu:`;
        bot.sendMessage(chatId, text, customerMenuKeyboard);
    }
});

// ============================================================
// 📝 MESSAGE HANDLER
// ============================================================

bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = msg.text || '';
    const username = msg.from.username || 'no_username';
    const firstName = msg.from.first_name || 'User';

    // Admin login
    if (isAdmin(chatId) && !isAuth(chatId) && text && !text.startsWith('/')) {
        if (text === BOT_PASSWORD) {
            auth(chatId);
            bot.sendMessage(chatId, `✅ Login Admin berhasil!\n\n🔥 BOT ADMIN MIKROTIK\n\nPilih menu:`, mainMenuKeyboard);
        } else {
            bot.sendMessage(chatId, '❌ Password salah!');
        }
        return;
    }

    // Wizard PPPoE
    if (isAdmin(chatId) && isAuth(chatId) && pppoeWizard.has(chatId)) {
        const wiz = pppoeWizard.get(chatId);
        
        // Wizard untuk custom quantity admin
        if (wiz.type === 'custom_qty') {
            const qty = parseInt(text.trim());
            if (isNaN(qty) || qty < 1 || qty > 1000) {
                bot.sendMessage(chatId, '❌ Masukkan angka valid (1-1000):');
                return;
            }
            pppoeWizard.delete(chatId);
            const total = calculatePrice(wiz.profile, qty);
            await bot.sendMessage(chatId, `🎫 KONFIRMASI\n\n📋 Profile: ${wiz.profile}\n📏 Panjang: ${wiz.length}\n📊 Jumlah: ${qty}\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n\nBuat sekarang?`, confirmKeyboard(wiz.profile, wiz.length, qty));
            return;
        }
        
        // Wizard untuk global finance edit
        if (wiz.type === 'global_finance_edit') {
            const amount = parseInt(text.trim());
            if (isNaN(amount) || amount < 0) {
                bot.sendMessage(chatId, '❌ Masukkan angka valid (positif):');
                return;
            }
            const targetChatId = wiz.targetChatId;
            const action = wiz.action;
            
            if (action === 'add') {
                userDeposits[targetChatId] = (userDeposits[targetChatId] || 0) + amount;
            } else {
                userDeposits[targetChatId] = (userDeposits[targetChatId] || 0) - amount;
                if (userDeposits[targetChatId] < 0) userDeposits[targetChatId] = 0;
            }
            saveDeposits(userDeposits);
            
            pppoeWizard.delete(chatId);
            
            // Notifikasi ke user
            try {
                if (action === 'add') {
                    await bot.sendMessage(targetChatId, `✅ *SALDO DITAMBAHKAN ADMIN*\n\n💰 Saldo bertambah: Rp ${amount.toLocaleString('id-ID')}\n💳 Total Saldo: Rp ${userDeposits[targetChatId].toLocaleString('id-ID')}`, { parse_mode: 'Markdown' });
                } else {
                    await bot.sendMessage(targetChatId, `⚠️ *SALDO DIKURANGI ADMIN*\n\n💰 Saldo dikurangi: Rp ${amount.toLocaleString('id-ID')}\n💳 Total Saldo: Rp ${userDeposits[targetChatId].toLocaleString('id-ID')}`, { parse_mode: 'Markdown' });
                }
            } catch (e) {
                console.error('Gagal notifikasi user:', e);
            }
            
            await bot.sendMessage(chatId, `✅ Berhasil! User ${targetChatId} saldo sekarang: Rp ${userDeposits[targetChatId].toLocaleString('id-ID')}`);
            
            // Refresh global finance
            showGlobalFinance(chatId);
            return;
        }
        
        if (wiz.type === 'add') {
            await handleAddWizardInput(chatId, text, wiz, msg);
            return;
        }
        if (wiz.type === 'edit') {
            await handleEditWizardInput(chatId, text, wiz, msg);
            return;
        }
        if (wiz.type === 'renew') {
            await handleRenewWizardInput(chatId, text, wiz, msg);
            return;
        }
        if (wiz.type === 'search') {
            pppoeWizard.delete(chatId);
            try {
                const secrets = await getPPPSecrets({ name: text });
                if (secrets.length === 0) {
                    bot.sendMessage(chatId, `❌ Secret dengan nama "${text}" tidak ditemukan.`, pppoeMenuKeyboard);
                    return;
                }
                
                // Tampilkan dengan ⚠️
                const buttons = [];
                for (const s of secrets.slice(0, 10)) {
                    const scheds = await getPPPSchedulers(s.name);
                    const sched = scheds.length > 0 ? scheds[0] : null;
                    let warningIcon = '';
                    
                    if (sched && sched.nextRun) {
                        const nextRun = new Date(sched.nextRun);
                        const now = new Date();
                        const diffDays = Math.ceil((nextRun - now) / (1000 * 60 * 60 * 24));
                        if (diffDays <= 7 && diffDays > 0) {
                            warningIcon = ' ⚠️';
                        }
                    }
                    
                    buttons.push([{ text: `${s.name}${warningIcon} | ${s.profile}`, callback_data: `ppp_detail_${s.name}` }]);
                }
                
                buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_pppoe' }]);
                bot.sendMessage(chatId, `🔍 Hasil pencarian "${text}" (${secrets.length} ditemukan):`, { reply_markup: { inline_keyboard: buttons } });
            } catch (err) {
                bot.sendMessage(chatId, `❌ Error: ${err.message}`);
            }
            return;
        }
    }
// Game custom bet wizard
if (pppoeWizard.has(chatId)) {
    const wiz = pppoeWizard.get(chatId);
    
    if (wiz.type === 'game_bet_custom') {
        const bet = parseInt(text.trim().replace(/[^0-9]/g, ''));
        
        if (isNaN(bet) || bet < 2000) {
            bot.sendMessage(chatId, '❌ Minimal bet Rp 2.000. Masukkan angka valid:');
            return;
        }
        
        if (wiz.mode === 'real') {
            const deposit = userDeposits[chatId] || 0;
            if (deposit < bet) {
                pppoeWizard.delete(chatId);
                bot.sendMessage(chatId, 
                    `❌ *SALDO TIDAK CUKUP*\n\n` +
                    `Dibutuhkan: Rp ${bet.toLocaleString('id-ID')}\n` +
                    `Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}`, 
                    {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '💵 Top Up Saldo', callback_data: 'menu_deposit_topup' }],
                                [{ text: '🔙 Menu Game', callback_data: 'menu_game' }]
                            ]
                        }
                    }
                );
                return;
            }
            
            // Deduct balance
            userDeposits[chatId] = deposit - bet;
            saveDeposits(depositData);
            
            const gameState = BlackjackGame.createGame(chatId, 'real', bet, userDeposits[chatId]);
            pppoeWizard.delete(chatId);
            
            bot.sendMessage(chatId, 
                BlackjackGame.formatGameScreen(gameState, true), 
                {
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
        } else {
            // Demo mode
            if (bet > 100000) {
                bot.sendMessage(chatId, '❌ Maksimal bet demo Rp 100.000. Masukkan angka lain:');
                return;
            }
            
            const gameState = BlackjackGame.createGame(chatId, 'demo', bet, 100000);
            pppoeWizard.delete(chatId);
            
            bot.sendMessage(chatId, 
                BlackjackGame.formatGameScreen(gameState, true), 
                {
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
        }
        return;
    }
}

    // Wizard Bayar Wifi - CUSTOMER
    if (wifiPaymentWizard.has(chatId)) {
        const wiz = wifiPaymentWizard.get(chatId);
        if (text === '/batal' || text.toLowerCase() === 'batal') {
            wifiPaymentWizard.delete(chatId);
            bot.sendMessage(chatId, '❌ Dibatalkan.', customerMenuKeyboard);
            return;
        }
        if (wiz.step === 'search') {
            wifiPaymentWizard.delete(chatId);
            try {
                const secrets = await getPPPSecrets({ name: text });
                if (secrets.length === 0) {
                    bot.sendMessage(chatId, `❌ Akun dengan nama "${text}" tidak ditemukan.\n\nCoba ketik nama lain atau hubungi admin.`, customerMenuKeyboard);
                    return;
                }
                // Simpan secrets untuk pagination
                wifiPaymentWizard.set(chatId, { 
                    type: 'select_account', 
                    secrets: secrets.slice(0, 50),
                    page: 0,
                    step: 'select' 
                });
                await showWifiAccountList(chatId, 0);
            } catch (err) {
                bot.sendMessage(chatId, `❌ Error: ${err.message}`, customerMenuKeyboard);
            }
            return;
        }
        // Wizard custom quantity customer
        if (wiz.type === 'custom_qty') {
            const qty = parseInt(text.trim());
            if (isNaN(qty) || qty < 1 || qty > 500) {
                bot.sendMessage(chatId, '❌ Masukkan angka valid (1-100):');
                return;
            }
            wifiPaymentWizard.delete(chatId);
            const profile = wiz.profile;
            const total = calculatePriceWithDiscount(profile, qty);
            const deposit = userDeposits[chatId] || 0;
            
            let textMsg = `💳 *KONFIRMASI PEMBELIAN*\n\n📋 Profile: ${profile}\n🔢 Jumlah: ${qty} voucher\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n💳 Saldo: Rp ${deposit.toLocaleString('id-ID')}\n\nPilih metode:`;
            
            const payButtons = [];
            if (deposit >= total) {
                payButtons.push([{ text: `💰 Bayar Saldo (Rp ${total.toLocaleString('id-ID')})`, callback_data: `pay_deposit_${profile}_${qty}_${total}` }]);
            }
            payButtons.push([{ text: '📱 Bayar QRIS', callback_data: `pay_qris_${profile}_${qty}_${total}` }]);
            payButtons.push([{ text: '🔙 Kembali', callback_data: `buy_${profile}` }]);
            
            await bot.sendMessage(chatId, textMsg, { 
                parse_mode: 'Markdown', 
                reply_markup: { inline_keyboard: payButtons } 
            });
            return;
        }
    }

    // Bukti pembayaran
    if (pendingPayments.has(chatId)) {
        const pending = pendingPayments.get(chatId);
        
        // Voucher payment proof
        if (pending && pending.status === 'waiting_proof' && pending.type === 'voucher') {
            const isProof = msg.photo || (text && (text.toLowerCase().includes('sudah') || text.toLowerCase().includes('bayar') || text.toLowerCase().includes('transfer')));
            if (isProof && ADMIN_CHAT_ID) {
                let caption = `🔔 *PEMBAYARAN BARU*\n\n👤 Dari: ${firstName}\n📱 Username: @${username}\n🆔 Chat ID: ${chatId}\n📋 Profile: ${pending.profile || '-'}\n🔢 Jumlah: ${pending.quantity || 0} voucher\n💰 Total: Rp ${(pending.total || 0).toLocaleString('id-ID')}\n⏰ Waktu: ${new Date().toLocaleString('id-ID')}\n\nStatus: ⏳ Menunggu konfirmasi${qrisInfoText}`;
                const adminKeyboard = {
                    reply_markup: { inline_keyboard: [[{ text: '✅ Terima', callback_data: `admin_approve_${chatId}_${pending.profile}_${pending.quantity}_${pending.total}` }, { text: '❌ Tolak', callback_data: `admin_reject_${chatId}_${pending.total}` }]] },
                    parse_mode: 'Markdown'
                };
                if (msg.photo) {
                    await bot.sendPhoto(ADMIN_CHAT_ID, msg.photo[msg.photo.length - 1].file_id, { caption, ...adminKeyboard });
                } else {
                    await bot.sendMessage(ADMIN_CHAT_ID, caption, adminKeyboard);
                }
                pending.status = 'pending_approval';
                pendingPayments.set(chatId, pending);
                bot.sendMessage(chatId, `⏳ Bukti pembayaran diterima!\n\nMenunggu konfirmasi dari admin...`);
                return;
            }
        }

        // Deposit proof
        if (pending && pending.type === 'deposit' && pending.status === 'waiting_proof') {
            const isProof = msg.photo || (text && (text.toLowerCase().includes('sudah') || text.toLowerCase().includes('bayar')));
            if (isProof && ADMIN_CHAT_ID) {
                let caption = `🔔 *TOP UP SALDO BARU*\n\n👤 Dari: ${firstName}\n📱 Username: @${username}\n🆔 Chat ID: ${chatId}\n💰 Nominal: Rp ${(pending.amount || 0).toLocaleString('id-ID')}\n⏰ Waktu: ${new Date().toLocaleString('id-ID')}\n\nStatus: ⏳ Menunggu konfirmasi${qrisInfoText}`;
                const adminKeyboard = {
                    reply_markup: { inline_keyboard: [[{ text: '✅ Terima Saldo', callback_data: `admin_deposit_approve_${chatId}_${pending.amount}` }, { text: '❌ Tolak', callback_data: `admin_deposit_reject_${chatId}` }]] },
                    parse_mode: 'Markdown'
                };
                if (msg.photo) {
                    await bot.sendPhoto(ADMIN_CHAT_ID, msg.photo[msg.photo.length - 1].file_id, { caption, ...adminKeyboard });
                } else {
                    await bot.sendMessage(ADMIN_CHAT_ID, caption, adminKeyboard);
                }
                pending.status = 'pending_approval';
                pendingPayments.set(chatId, pending);
                bot.sendMessage(chatId, `⏳ Bukti top up diterima!\n\nMenunggu konfirmasi admin...`);
                return;
            }
        }

        // Wifi payment proof
        if (pending && pending.type === 'wifi_payment' && pending.status === 'waiting_proof') {
            const isProof = msg.photo || (text && (text.toLowerCase().includes('sudah') || text.toLowerCase().includes('bayar') || text.toLowerCase().includes('transfer')));
            if (isProof && ADMIN_CHAT_ID) {
                let caption = `🔔 *PEMBAYARAN WIFI BARU*\n\n👤 Dari: ${firstName}\n📱 Username: @${username}\n🆔 Chat ID: ${chatId}\n👤 Akun: ${pending.secretName}\n📦 Paket: ${pending.packageName}\n💰 Harga: Rp ${(pending.price || 0).toLocaleString('id-ID')}\n⏰ Waktu: ${new Date().toLocaleString('id-ID')}\n\nStatus: ⏳ Menunggu konfirmasi${qrisInfoText}`;
                const adminKeyboard = {
                    reply_markup: { inline_keyboard: [[{ text: '✅ Terima & Perpanjang', callback_data: `admin_wifi_approve_${chatId}_${pending.secretName}_${pending.price}` }, { text: '❌ Tolak', callback_data: `admin_wifi_reject_${chatId}` }]] },
                    parse_mode: 'Markdown'
                };
                if (msg.photo) {
                    await bot.sendPhoto(ADMIN_CHAT_ID, msg.photo[msg.photo.length - 1].file_id, { caption, ...adminKeyboard });
                } else {
                    await bot.sendMessage(ADMIN_CHAT_ID, caption, adminKeyboard);
                }
                pending.status = 'pending_approval';
                pendingPayments.set(chatId, pending);
                bot.sendMessage(chatId, `⏳ Bukti pembayaran diterima!\n\nMenunggu konfirmasi admin...`);
                return;
            }
        }
    }

    if (!text || text.startsWith('/') || isAuth(chatId)) return;
    if (text === BOT_PASSWORD) {
        auth(chatId);
        bot.sendMessage(chatId, `✅ Login berhasil!\n\n🔥 BOT VOUCHER MIKROTIK`, mainMenuKeyboard);
    }
});

// ============================================================
// 🧩 WIZARD FUNCTIONS
// ============================================================

async function handleAddWizardInput(chatId, text, wiz, msg) {
    const step = wiz.step;
    if (text === '/batal' || text.toLowerCase() === 'batal') {
        pppoeWizard.delete(chatId);
        bot.sendMessage(chatId, '❌ Dibatalkan.', pppoeMenuKeyboard);
        return;
    }

    if (step === 'name') {
        if (!text || text.trim().length < 1) { bot.sendMessage(chatId, '❌ Nama tidak boleh kosong.'); return; }
        wiz.data.name = text.trim();
        wiz.step = 'password';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Nama: *${wiz.data.name}*\n\n🔑 *Langkah 2/9 - Password*\nMasukkan password untuk secret ini:`, { parse_mode: 'Markdown' });
    } else if (step === 'password') {
        wiz.data.password = text.trim();
        wiz.step = 'service';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Password: *${wiz.data.password}*\n\n🛠️ *Langkah 3/9 - Service*\nPilih type service:`, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: 'any', callback_data: 'wiz_service_any' }, { text: 'pppoe', callback_data: 'wiz_service_pppoe' }],
                    [{ text: 'pptp', callback_data: 'wiz_service_pptp' }, { text: 'l2tp', callback_data: 'wiz_service_l2tp' }],
                    [{ text: '❌ Batal', callback_data: 'ppp_add_cancel' }]
                ]
            }
        });
    } else if (step === 'mainProfile') {
        wiz.data.mainProfile = text.trim();
        wiz.step = 'fupProfile';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Main Profile: *${wiz.data.mainProfile}*\n\n🔄 *Langkah 5/9 - FUP Profile*\nMasukkan FUP Profile (isi sama dengan Main Profile untuk NON FUP):\n\nContoh: ISOLIR`, { parse_mode: 'Markdown' });
    } else if (step === 'fupProfile') {
        wiz.data.fupProfile = text.trim();
        wiz.step = 'validity';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ FUP Profile: *${wiz.data.fupProfile}*\n\n📅 *Langkah 6/9 - Validity*\nMasukkan masa aktif (isi 0 untuk NON Expired)\n\nFormat: w=minggu, d=hari, h=jam, m=menit\nContoh: 30d | 12w6d | 2w | 1m`, { parse_mode: 'Markdown' });
    } else if (step === 'validity') {
        wiz.data.validity = text.trim();
        wiz.step = 'gracePeriod';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Validity: *${wiz.data.validity}*\n\n⏳ *Langkah 7/9 - Grace Period*\nMasukkan masa tenggang setelah validity habis (isi 0 jika tidak ada)\n\nContoh: 1m | 1d | 12h`, { parse_mode: 'Markdown' });
    } else if (step === 'gracePeriod') {
        wiz.data.gracePeriod = text.trim();
        wiz.step = 'startDate';
        pppoeWizard.set(chatId, wiz);
        const today = formatDateDisplay(new Date());
        bot.sendMessage(chatId, `✅ Grace Period: *${wiz.data.gracePeriod}*\n\n📆 *Langkah 8/9 - Start Date*\nMasukkan tanggal mulai (atau ketik "hari ini" untuk hari ini)\n\nFormat: YYYY-MM-DD\nContoh: ${today}`, { parse_mode: 'Markdown' });
    } else if (step === 'startDate') {
        let sd = text.trim().toLowerCase();
        if (sd === 'hari ini' || sd === 'today') sd = formatDateDisplay(new Date());
        wiz.data.startDate = sd;
        wiz.step = 'localRemote';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Start Date: *${wiz.data.startDate}*\n\n🌐 *Langkah 9/9 - Local & Remote Address*\nMasukkan Local Address dan Remote Address (pisah dengan spasi, atau ketik "skip" untuk lewati)\n\nContoh: 192.168.1.1 192.168.1.100\nAtau: skip`, { parse_mode: 'Markdown' });
    } else if (step === 'localRemote') {
        if (text.trim().toLowerCase() !== 'skip') {
            const parts = text.trim().split(/\s+/);
            if (parts.length >= 1) wiz.data.localAddress = parts[0];
            if (parts.length >= 2) wiz.data.remoteAddress = parts[1];
        }
        wiz.step = 'confirm';
        pppoeWizard.set(chatId, wiz);
        const d = wiz.data;
        const validitySec = parseValidityToSeconds(d.validity);
        let endDateStr = '-';
        if (validitySec > 0 && d.startDate) {
            try {
                const endDate = calcEndDate(d.startDate, validitySec);
                endDateStr = formatDateDisplay(endDate);
            } catch(e) {}
        }
        let summary = `📋 *KONFIRMASI PPPoE SECRET BARU*\n\n`;
        summary += `👤 Name: \`${d.name}\`\n`;
        summary += `🔑 Password: \`${d.password}\`\n`;
        summary += `🛠️ Service: ${d.service || 'any'}\n`;
        summary += `📋 Main Profile: ${d.mainProfile}\n`;
        summary += `🔄 FUP Profile: ${d.fupProfile}\n`;
        summary += `📅 Validity: ${d.validity || '0'}\n`;
        summary += `⏳ Grace Period: ${d.gracePeriod || '0'}\n`;
        summary += `📆 Start: ${d.startDate}\n`;
        summary += `🏁 End: ${endDateStr}\n`;
        summary += `🏠 Local: ${d.localAddress || '-'}\n`;
        summary += `📡 Remote: ${d.remoteAddress || '-'}\n`;
        if (validitySec > 0) summary += `\n📅 Scheduler otomatis dibuat!`;
        bot.sendMessage(chatId, summary, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [[
                    { text: '✅ Ya, Buat', callback_data: 'ppp_add_confirm' },
                    { text: '❌ Batal', callback_data: 'ppp_add_cancel' }
                ]]
            }
        });
    }
}

async function handleEditWizardInput(chatId, text, wiz, msg) {
    const step = wiz.step;
    
    if (text === '/batal' || text.toLowerCase() === 'batal') {
        pppoeWizard.delete(chatId);
        bot.sendMessage(chatId, '❌ Dibatalkan.', pppoeMenuKeyboard);
        return;
    }
    
    if (step === 'field_value') {
        const field = wiz.editField;
        const value = text.trim();
        
        // Validasi wizard data lengkap
        if (!wiz.secretId) {
            console.error(`[ERROR] secretId missing in wizard!`);
            pppoeWizard.delete(chatId);
            bot.sendMessage(chatId, '❌ Error: Data secret tidak lengkap. Silahkan coba lagi dari awal.', pppoeMenuKeyboard);
            return;
        }
        
        if (!field) {
            console.error(`[ERROR] editField missing in wizard!`);
            pppoeWizard.delete(chatId);
            bot.sendMessage(chatId, '❌ Error: Field yang akan diedit tidak diketahui.', pppoeMenuKeyboard);
            return;
        }
        
        // SIMPAN DATA SEBELUM DELETE WIZARD
        const secretId = wiz.secretId;
        const secretName = wiz.secretName;
        
        pppoeWizard.delete(chatId);
        
        try {
            // Buat data update dengan mapping field MikroTik
            const updateData = {};
            
            // Mapping field names
            const fieldMapping = {
                'password': 'password',
                'profile': 'profile',
                'service': 'service',
                'comment': 'comment',
                'localAddress': 'local-address',
                'remoteAddress': 'remote-address'
            };
            
            const mikrotikField = fieldMapping[field] || field;
            updateData[mikrotikField] = value;
            
            console.log(`[DEBUG] Edit secret ${secretName}, ID=${secretId}, field=${field}, value=${value}`);
            
            // Panggil edit dengan ID yang benar
            await editPPPSecret(secretId, updateData);
            
            bot.sendMessage(chatId, `✅ Field *${field}* berhasil diubah ke: \`${value}\``, {
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '📋 Lihat Detail', callback_data: `ppp_detail_${secretName}` },
                        { text: '🔙 Menu PPPoE', callback_data: 'menu_pppoe' }
                    ]]
                }
            });
        } catch (err) {
            console.error(`[ERROR] Edit failed:`, err.message);
            bot.sendMessage(chatId, `❌ Gagal edit: ${err.message}`, {
                reply_markup: {
                    inline_keyboard: [[
                        { text: '🔙 Kembali', callback_data: `ppp_detail_${secretName}` },
                        { text: '🏠 Menu PPPoE', callback_data: 'menu_pppoe' }
                    ]]
                }
            });
        }
    }
}
function isValidVoucherComment(comment) {
    if (!comment || typeof comment !== 'string') return false;
    
    // FIX: Gunakan non-greedy (.+?) agar profile bisa mengandung strip (-)
    // Format: vc-(profile apa pun)-(dd.mm.yy)-(TELEGRAM|WEB)
    const validPattern = /^vc-(.+?)-\d{2}\.\d{2}\.\d{2,4}-(TELEGRAM|WEB)$/i;
    
    return validPattern.test(comment.trim());
}

async function handleRenewWizardInput(chatId, text, wiz, msg) {
    const step = wiz.step;
    if (text === '/batal' || text.toLowerCase() === 'batal') {
        pppoeWizard.delete(chatId);
        bot.sendMessage(chatId, '❌ Dibatalkan.', pppoeMenuKeyboard);
        return;
    }
    if (step === 'validity') {
        wiz.data.validity = text.trim();
        wiz.step = 'gracePeriod';
        pppoeWizard.set(chatId, wiz);
        bot.sendMessage(chatId, `✅ Validity: *${wiz.data.validity}*\n\n⏳ Grace Period:\nMasukkan masa tenggang (atau 0):`, { parse_mode: 'Markdown' });
    } else if (step === 'gracePeriod') {
        wiz.data.gracePeriod = text.trim();
        wiz.step = 'startDate';
        pppoeWizard.set(chatId, wiz);
        const today = formatDateDisplay(new Date());
        bot.sendMessage(chatId, `✅ Grace Period: *${wiz.data.gracePeriod}*\n\n📆 Start Date:\nMasukkan tanggal mulai (atau "hari ini")\n\nFormat: YYYY-MM-DD\nContoh: ${today}`, { parse_mode: 'Markdown' });
    } else if (step === 'startDate') {
        let sd = text.trim().toLowerCase();
        if (sd === 'hari ini' || sd === 'today') sd = formatDateDisplay(new Date());
        wiz.data.startDate = sd;
        pppoeWizard.delete(chatId);
        bot.sendMessage(chatId, `⏳ Memproses renew...`);
        try {
            await renewPPPSecret(wiz.secretName, wiz.data.mainProfile, wiz.data.validity, wiz.data.startDate, wiz.data.fupProfile, wiz.data.gracePeriod);
            bot.sendMessage(chatId, `✅ *Renew berhasil!*\n\n👤 ${wiz.secretName}\n📋 Profile: ${wiz.data.mainProfile}\n📅 Validity: ${wiz.data.validity}\n📆 Start: ${wiz.data.startDate}`, {
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '📋 Lihat Detail', callback_data: `ppp_detail_${wiz.secretName}` },
                        { text: '🔙 Menu PPPoE', callback_data: 'menu_pppoe' }
                    ]]
                }
            });
        } catch (err) {
            bot.sendMessage(chatId, `❌ Gagal renew: ${err.message}`);
        }
    }
}

// ============================================================
// 🎯 CALLBACK QUERY HANDLER
// ============================================================

bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const data = query.data;
    const msgId = query.message.message_id;
    const username = query.from.username || 'no_username';
    const firstName = query.from.first_name || 'User';

    // Admin actions
    if (data.startsWith('admin_')) {
        if (String(chatId) !== String(ADMIN_CHAT_ID)) {
            await bot.answerCallbackQuery(query.id, { text: '❌ Hanya admin!' });
            return;
        }
        const parts = data.split('_');
        const action = parts[1];

        // Deposit approve
        if (action === 'deposit' && parts[2] === 'approve') {
            const targetChatId = parts[3];
            const amount = parseInt(parts[4]);
            userDeposits[targetChatId] = (userDeposits[targetChatId] || 0) + amount;
            saveDeposits(userDeposits);
            
            // Notifikasi ke customer
            await bot.sendMessage(targetChatId, `✅ *TOP UP SALDO BERHASIL!*\n\n💰 Saldo bertambah: Rp ${amount.toLocaleString('id-ID')}\n💳 Total Saldo: Rp ${userDeposits[targetChatId].toLocaleString('id-ID')}\n\nTerima kasih!`, { parse_mode: 'Markdown' });
            
            // Notifikasi ke admin
            try { 
                await bot.editMessageText(`✅ Top Up Saldo Rp ${amount.toLocaleString('id-ID')} untuk ${targetChatId} BERHASIL DIAPPROVE`, { chat_id: chatId, message_id: msgId }); 
            } catch (e) { 
                await bot.sendMessage(chatId, `✅ Top Up diterima`); 
            }
            
            pendingPayments.delete(parseInt(targetChatId));
            await bot.answerCallbackQuery(query.id, { text: 'Top Up diterima!' });
            return;
        }

        // Deposit reject
        if (action === 'deposit' && parts[2] === 'reject') {
            const targetChatId = parts[3];
            await bot.sendMessage(targetChatId, '❌ Top Up Saldo ditolak.');
            try { await bot.editMessageText('❌ Top Up ditolak', { chat_id: chatId, message_id: msgId }); }
            catch (e) { await bot.sendMessage(chatId, '❌ Top Up ditolak'); }
            pendingPayments.delete(parseInt(targetChatId));
            await bot.answerCallbackQuery(query.id, { text: 'Top Up ditolak!' });
            return;
        }

        // Voucher approve
        if (action === 'approve') {
            const targetChatId = parts[2];
            const profile = parts[3];
            const quantity = parseInt(parts[4]);
            const total = parseInt(parts[5]);
            const vouchers = [];
            for (let i = 0; i < quantity; i++) {
                try { const code = generateVoucher(6); await createVoucher(profile, code); vouchers.push(code); }
                catch (err) { console.error('Error creating voucher:', err); }
            }
            if (vouchers.length > 0) {
                // Notifikasi ke customer
                let out = `✅ *PEMBAYARAN DIKONFIRMASI!*\n\n🎫 *Voucher Anda:*\n\n`;
                vouchers.forEach((v, i) => out += `${i+1}. \`${v}\`\n`);
                out += `\n📋 Profile: ${profile}\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n\nSelamat menikmati! 🎉`;
                await bot.sendMessage(targetChatId, out, { parse_mode: 'Markdown' });
                
                // Notifikasi ke admin
                try { 
                    await bot.editMessageText(`✅ Voucher Approved & sent to ${targetChatId} BERHASIL`, { chat_id: chatId, message_id: msgId }); 
                } catch (e) { 
                    await bot.sendMessage(chatId, `✅ Approved`); 
                }
                
                pendingPayments.delete(parseInt(targetChatId));
            }
        } else if (action === 'reject') {
            const targetChatId = parts[2];
            await bot.sendMessage(targetChatId, `❌ Pembayaran ditolak.`);
            try { await bot.editMessageText('❌ Rejected', { chat_id: chatId, message_id: msgId }); }
            catch (e) { await bot.sendMessage(chatId, '❌ Rejected'); }
            pendingPayments.delete(parseInt(targetChatId));
        }
        
        // Wifi approve
        if (action === 'wifi' && parts[2] === 'approve') {
            const targetChatId = parts[3];
            const secretName = parts[4];
            const price = parseInt(parts[5]);
            
            try {
                const result = await extendScheduler(secretName, 30);
                const scheds = await getPPPSchedulers(secretName);
                const sched = scheds[0];
                const endDateStr = sched ? sched.nextRun || 'Unknown' : 'Unknown';
                
                // Notifikasi ke customer
                await bot.sendMessage(targetChatId, 
                    `✅ *TERIMA KASIH!*\n\n` +
                    `Terima kasih atas pembayaran Anda sebesar Rp ${price.toLocaleString('id-ID')} telah kami terima.\n` +
                    `Semoga puas dengan layanan kami.\n\n` +
                    `👤 Untuk akun *${secretName}* sudah diperpanjang 30 hari.\n` +
                    `📅 Masa aktif hingga: ${endDateStr}\n\n` +
                    `Terima kasih 🙏`, 
                    { 
                        parse_mode: 'Markdown',
                        reply_markup: { inline_keyboard: [[{ text: '🏠 HOME', callback_data: 'back_customer' }]] }
                    }
                );
                
                // Notifikasi ke admin
                try { 
                    await bot.editMessageText(
                        `✅ Wifi Payment BERHASIL DIAPPROVE\n👤 Akun: ${secretName}\n💰 Rp ${price.toLocaleString('id-ID')}\n📅 Diperpanjang 30 hari`, 
                        { chat_id: chatId, message_id: msgId }
                    ); 
                } catch (e) { 
                    await bot.sendMessage(chatId, `✅ Wifi payment approved`); 
                }
                
                pendingPayments.delete(parseInt(targetChatId));
                await bot.answerCallbackQuery(query.id, { text: 'Pembayaran diterima!' });
                
            } catch (err) {
                await bot.sendMessage(chatId, `❌ Gagal memperpanjang: ${err.message}`);
                await bot.answerCallbackQuery(query.id, { text: 'Error!' });
            }
            return;
        }

        // Wifi reject
        if (action === 'wifi' && parts[2] === 'reject') {
            const targetChatId = parts[3];
            await bot.sendMessage(targetChatId, `❌ Pembayaran Wifi ditolak.\nSilahkan hubungi admin untuk informasi lebih lanjut.`);
            try { await bot.editMessageText('❌ Wifi Payment Rejected', { chat_id: chatId, message_id: msgId }); }
            catch (e) { await bot.sendMessage(chatId, '❌ Rejected'); }
            pendingPayments.delete(parseInt(targetChatId));
            await bot.answerCallbackQuery(query.id, { text: 'Ditolak!' });
            return;
        }
        
        await bot.answerCallbackQuery(query.id);
        return;
    }

    // Check auth
        // Check auth - TAMBAHKAN 'voucher_' dan 'menu_voucher_list'
    const needsAuth = ['menu_vc', 'menu_profiles', 'menu_status', 'menu_online', 'menu_traffic', 'menu_pppoe',
        'ppp_', 'confirm_', 'wiz_', 'menu_ppp_active', 'adminvc_', 'menu_global_finance', 'global_', 
        'menu_voucher_list', 'voucher_'];  // <-- TAMBAH INI

    const isAdminAction = needsAuth.some(prefix => data.startsWith(prefix));
    if (isAdminAction && !isAuth(chatId) && !isAdmin(chatId)) {
        await bot.answerCallbackQuery(query.id, { text: '🔐 Fitur admin - Login dulu!' });
        return;
    }

       try {
        console.log(`[DEBUG] Callback query: data="${data}"`);
        await bot.answerCallbackQuery(query.id);



        // ============================================================
        // GLOBAL KEUANGAN
        // ============================================================
        if (data === 'menu_global_finance') {
            await showGlobalFinance(chatId, msgId);
        }
        
        else if (data.startsWith('global_user_')) {
            const targetChatId = data.replace('global_user_', '');
            const currentSaldo = userDeposits[targetChatId] || 0;
            
            await bot.editMessageText(
                `💰 *KELOLA SALDO USER*\n\n` +
                `🆔 User ID: ${targetChatId}\n` +
                `💳 Saldo Saat Ini: Rp ${currentSaldo.toLocaleString('id-ID')}\n\n` +
                `Pilih aksi:`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '➕ Tambah Saldo', callback_data: `global_add_${targetChatId}` }],
                            [{ text: '➖ Kurangi Saldo', callback_data: `global_subtract_${targetChatId}` }],
                            [{ text: '🔙 Kembali', callback_data: 'menu_global_finance' }]
                        ]
                    }
                }
            );
        }
		
        
        else if (data.startsWith('global_add_')) {
            const targetChatId = data.replace('global_add_', '');
            pppoeWizard.set(chatId, {
                type: 'global_finance_edit',
                targetChatId: targetChatId,
                action: 'add'
            });
            await bot.editMessageText(
                `➕ *TAMBAH SALDO*\n\n` +
                `User: ${targetChatId}\n` +
                `Saldo saat ini: Rp ${(userDeposits[targetChatId] || 0).toLocaleString('id-ID')}\n\n` +
                `Masukkan jumlah saldo yang akan ditambahkan:`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
        }
        
        else if (data.startsWith('global_subtract_')) {
            const targetChatId = data.replace('global_subtract_', '');
            pppoeWizard.set(chatId, {
                type: 'global_finance_edit',
                targetChatId: targetChatId,
                action: 'subtract'
            });
            await bot.editMessageText(
                `➖ *KURANGI SALDO*\n\n` +
                `User: ${targetChatId}\n` +
                `Saldo saat ini: Rp ${(userDeposits[targetChatId] || 0).toLocaleString('id-ID')}\n\n` +
                `Masukkan jumlah saldo yang akan dikurangi:`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
        }

        // ============================================================
        // 🌐 PPPoE MENU
        // ============================================================

        else if (data === 'menu_pppoe') {
            await bot.editMessageText(`🌐 *MANAJEMEN PPPoE SECRET*\n\nPilih aksi:`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', ...pppoeMenuKeyboard });
        }

        // List secrets - TANPA INDIKATOR AKTIF/MATI, TAMBAH ⚠️ UNTUK KADALUARSA < 7 HARI
        else if (data.startsWith('ppp_list_')) {
            const page = parseInt(data.replace('ppp_list_', '')) || 0;
            const PAGE_SIZE = 10;
            await bot.editMessageText('⏳ Mengambil data...', { chat_id: chatId, message_id: msgId });
            const secrets = await getPPPSecrets();
            if (secrets.length === 0) {
                await bot.editMessageText('📋 Tidak ada PPP Secret.', { chat_id: chatId, message_id: msgId, ...pppoeMenuKeyboard });
                return;
            }
            
            const total = secrets.length;
            const start = page * PAGE_SIZE;
            const slice = secrets.slice(start, start + PAGE_SIZE);
            
            // Ambil scheduler untuk semua secret di slice ini
            const buttons = [];
            for (const s of slice) {
                const scheds = await getPPPSchedulers(s.name);
                const sched = scheds.length > 0 ? scheds[0] : null;
                let warningIcon = '';
                
                if (sched && sched.nextRun) {
                    const nextRun = new Date(sched.nextRun);
                    const now = new Date();
                    const diffDays = Math.ceil((nextRun - now) / (1000 * 60 * 60 * 24));
                    if (diffDays <= 7 && diffDays > 0) {
                        warningIcon = ' ⚠️';
                    }
                }
                
                buttons.push([{ text: `${s.name}${warningIcon} | ${s.profile}`, callback_data: `ppp_detail_${s.name}` }]);
            }
            
            const nav = [];
            if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `ppp_list_${page - 1}` });
            if (start + PAGE_SIZE < total) nav.push({ text: '▶️ Next', callback_data: `ppp_list_${page + 1}` });
            if (nav.length > 0) buttons.push(nav);
            buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_pppoe' }]);
            
            const headerText = `📋 *PPP SECRETS* (${total} total, hal ${page + 1}/${Math.ceil(total/PAGE_SIZE)})\n\n⚠️ = Kadaluarsa < 7 hari`;
                
            await bot.editMessageText(headerText, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: buttons }
            });
        }

        else if (data === 'ppp_search') {
            pppoeWizard.set(chatId, { type: 'search' });
            await bot.editMessageText(`🔍 *Cari PPP Secret*\n\nKetik nama atau sebagian nama secret:`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
        }

        else if (data.startsWith('ppp_detail_')) {
            const secretName = data.replace('ppp_detail_', '');
            await bot.editMessageText('⏳ Mengambil detail...', { chat_id: chatId, message_id: msgId });
            const secret = await getPPPSecretDetail(secretName);
            if (!secret) {
                await bot.editMessageText(`❌ Secret "${secretName}" tidak ditemukan.`, { chat_id: chatId, message_id: msgId, ...pppoeMenuKeyboard });
                return;
            }
            const scheds = await getPPPSchedulers(secretName);
            const sched = scheds.length > 0 ? scheds[0] : null;
            const usage = await getPPPUsageStats(secretName);

            const info = formatSecretInfo(secret, sched, usage);
            
            await bot.editMessageText(info, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '✏️ Edit Secret', callback_data: `ppp_edit_${secretName}` }, { text: '🔄 Renew', callback_data: `ppp_renew_${secretName}` }],
                        [{ text: '➕ Perpanjang 30d', callback_data: `ppp_extend_${secretName}` }, { text: '🔌 Disconnect', callback_data: `ppp_disconnect_${secretName}` }],
                        [{ text: '🗑️ Hapus Secret', callback_data: `ppp_delete_confirm_${secretName}` }],
                        [{ text: '🔙 Daftar Secret', callback_data: 'ppp_list_0' }, { text: '🏠 Menu PPPoE', callback_data: 'menu_pppoe' }]
                    ]
                }
            });
        }
        // ============================================================
        // PPP EDIT - TOMBOL "EDIT SECRET" (tampilkan menu pilihan field)
        // ============================================================
        else if (data.startsWith('ppp_edit_') && !data.includes('_field_')) {
            const secretName = data.replace('ppp_edit_', '');
            
            console.log(`[DEBUG] Edit menu for: ${secretName}`);
            
            await bot.editMessageText(`✏️ *EDIT SECRET: ${secretName}*\n\nPilih field yang ingin diedit:`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '🔑 Password', callback_data: `ppp_edit_field_${secretName}_password` }, 
                            { text: '📋 Profile', callback_data: `ppp_edit_field_${secretName}_profile` }
                        ],
                        [
                            { text: '🛠️ Service', callback_data: `ppp_edit_field_${secretName}_service` }, 
                            { text: '💬 Comment', callback_data: `ppp_edit_field_${secretName}_comment` }
                        ],
                        [
                            { text: '🏠 Local Addr', callback_data: `ppp_edit_field_${secretName}_localAddress` }, 
                            { text: '📡 Remote Addr', callback_data: `ppp_edit_field_${secretName}_remoteAddress` }
                        ],
                        [{ text: '🔙 Kembali', callback_data: `ppp_detail_${secretName}` }]
                    ]
                }
            });
        }
// ============================================================
// 📋 VOUCHER LIST MANAGEMENT FUNCTIONS (BARU)
// ============================================================

// Fungsi untuk cek apakah comment valid (format: vc-profile-tanggal-TELEGRAM atau vc-profile-tanggal-WEB)

        else if (data === 'menu_voucher_list') {
            await bot.editMessageText(
                `📋 *VOUCHER LIST MANAGEMENT*\n\n` +
                `Pilih opsi:`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    ...voucherListMenuKeyboard
                }
            );
        }
        
        // Lihat semua voucher dengan pagination
        else if (data.startsWith('voucher_list_all_')) {
            const page = parseInt(data.replace('voucher_list_all_', '')) || 0;
            const PAGE_SIZE = 20;
            
            await bot.editMessageText('⏳ Mengambil data voucher...', { chat_id: chatId, message_id: msgId });
            
            try {
                const users = await getHotspotUsers();
                const total = users.length;
                const start = page * PAGE_SIZE;
                const slice = users.slice(start, start + PAGE_SIZE);
                
                if (total === 0) {
                    await bot.editMessageText(
                        '📋 *VOUCHER LIST*\n\nTotal Voucher: 0\n\nTidak ada voucher.', 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'Markdown',
                            reply_markup: {
                                inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]]
                            }
                        }
                    );
                    return;
                }
                
                // Format output copy-friendly
                let text = `📋 *VOUCHER LIST*\n\n`;
                text += `Total Voucher: ${total}\n\n`;
                
                slice.forEach((u, i) => {
                    text += `${start + i + 1}. ${u.name}\n`;
                });
                
                // Pagination buttons
                const buttons = [];
                const nav = [];
                if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `voucher_list_all_${page - 1}` });
                if (start + PAGE_SIZE < total) nav.push({ text: '▶️ Next', callback_data: `voucher_list_all_${page + 1}` });
                if (nav.length > 0) buttons.push(nav);
                
                buttons.push([{ text: '📁 Filter by Profile', callback_data: 'voucher_filter_profile' }]);
                buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]);
                
                await bot.editMessageText(text, {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: buttons }
                });
                
            } catch (err) {
                await bot.editMessageText(
                    `❌ Error: ${err.message}`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
                    }
                );
            }
        }
        
        // Filter by Profile - Tampilkan daftar profile
        else if (data === 'voucher_filter_profile') {
            await bot.editMessageText('⏳ Mengambil daftar profile...', { chat_id: chatId, message_id: msgId });
            
            try {
                const profiles = await getUniqueProfilesFromUsers();
                
                if (profiles.length === 0) {
                    await bot.editMessageText(
                        '📁 *FILTER BY PROFILE*\n\nTidak ada profile ditemukan.', 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'Markdown',
                            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
                        }
                    );
                    return;
                }
                
                const buttons = profiles.map(p => {
                    return [{ text: `[${p}]`, callback_data: `voucher_profile_${p}` }];
                });
                
                buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]);
                
                await bot.editMessageText(
                    `📁 *FILTER BY PROFILE*\n\nPilih profile:`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        parse_mode: 'Markdown',
                        reply_markup: { inline_keyboard: buttons }
                    }
                );
                
            } catch (err) {
                await bot.editMessageText(
                    `❌ Error: ${err.message}`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
                    }
                );
            }
        }
        
        // Pilih profile -> Tampilkan group by comment
        else if (data.startsWith('voucher_profile_')) {
            const profile = data.replace('voucher_profile_', '');
            
            await bot.editMessageText('⏳ Mengelompokkan by comment...', { chat_id: chatId, message_id: msgId });
            
            try {
                const groups = await getCommentGroups(profile);
                
                if (groups.length === 0) {
                    await bot.editMessageText(
                        `📁 *PROFILE: ${profile}*\n\nTidak ada voucher dengan profile ini.`, 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'Markdown',
                            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'voucher_filter_profile' }]] }
                        }
                    );
                    return;
                }
                
                const buttons = groups.map(g => {
                    return [{ text: `${g.comment} [${g.count}]`, callback_data: `voucher_comment_${profile}_${encodeURIComponent(g.comment)}` }];
                });
                
                buttons.push([{ text: '🔙 Pilih Profile Lain', callback_data: 'voucher_filter_profile' }]);
                buttons.push([{ text: '🏠 Menu Voucher', callback_data: 'menu_voucher_list' }]);
                
                await bot.editMessageText(
                    `📁 *PROFILE: ${profile}*\n\n` +
                    `Total Group: ${groups.length}\n` +
                    `Total Voucher: ${groups.reduce((sum, g) => sum + g.count, 0)}\n\n` +
                    `Pilih group (comment):`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        parse_mode: 'Markdown',
                        reply_markup: { inline_keyboard: buttons }
                    }
                );
                
            } catch (err) {
                await bot.editMessageText(
                    `❌ Error: ${err.message}`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'voucher_filter_profile' }]] }
                    }
                );
            }
        }
        
        // Pilih comment -> Tampilkan list voucher
        else if (data.startsWith('voucher_comment_')) {
            const rest = data.replace('voucher_comment_', '');
            const firstUnderscore = rest.indexOf('_');
            const profile = rest.substring(0, firstUnderscore);
            const comment = decodeURIComponent(rest.substring(firstUnderscore + 1));
            
            // Simpan ke wizard untuk pagination
            voucherListWizard.set(chatId, {
                profile: profile,
                comment: comment,
                page: 0
            });
            
            await showVoucherListByComment(chatId, profile, comment, 0, msgId);
        }
        
        // Pagination untuk list by comment
        else if (data.startsWith('voucher_comment_page_')) {
            const page = parseInt(data.replace('voucher_comment_page_', ''));
            const wiz = voucherListWizard.get(chatId);
            
            if (wiz) {
                wiz.page = page;
                voucherListWizard.set(chatId, wiz);
                await showVoucherListByComment(chatId, wiz.profile, wiz.comment, page, msgId);
            }
        }
        
        // Remove by Comment - Konfirmasi
        else if (data.startsWith('voucher_remove_confirm_')) {
            const rest = data.replace('voucher_remove_confirm_', '');
            const firstUnderscore = rest.indexOf('_');
            const profile = rest.substring(0, firstUnderscore);
            const comment = decodeURIComponent(rest.substring(firstUnderscore + 1));
            
            try {
                const users = await getHotspotUsersByComment(comment);
                const count = users.length;
                
                await bot.editMessageText(
                    `⚠️ *KONFIRMASI HAPUS*\n\n` +
                    `Comment: ${comment}\n` +
                    `Profile: ${profile}\n` +
                    `Total Voucher: ${count}\n\n` +
                    `Yakin ingin menghapus semua voucher dengan comment ini?\n` +
                    `⚠️ Tindakan ini TIDAK BISA dibatalkan!`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [
                                [
                                    { text: '✅ YA, HAPUS', callback_data: `voucher_remove_do_${profile}_${encodeURIComponent(comment)}` },
                                    { text: '❌ TIDAK', callback_data: `voucher_comment_${profile}_${encodeURIComponent(comment)}` }
                                ]
                            ]
                        }
                    }
                );
                
            } catch (err) {
                await bot.editMessageText(
                    `❌ Error: ${err.message}`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_voucher_list' }]] }
                    }
                );
            }
        }
        
        // Eksekusi hapus by comment
        else if (data.startsWith('voucher_remove_do_')) {
            const rest = data.replace('voucher_remove_do_', '');
            const firstUnderscore = rest.indexOf('_');
            const profile = rest.substring(0, firstUnderscore);
            const comment = decodeURIComponent(rest.substring(firstUnderscore + 1));
            
            await bot.editMessageText('⏳ Menghapus voucher...', { chat_id: chatId, message_id: msgId });
            
            try {
                const result = await removeHotspotUsersByComment(comment);
                
                if (result.success) {
                    await bot.editMessageText(
                        `✅ *BERHASIL DIHAPUS*\n\n` +
                        `Comment: ${comment}\n` +
                        `Berhasil dihapus: ${result.count} voucher\n` +
                        `Total target: ${result.total} voucher`, 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'Markdown',
                            reply_markup: {
                                inline_keyboard: [
                                    [{ text: '📁 Kembali ke Profile', callback_data: `voucher_profile_${profile}` }],
                                    [{ text: '🏠 Menu Voucher', callback_data: 'menu_voucher_list' }]
                                ]
                            }
                        }
                    );
                } else {
                    await bot.editMessageText(
                        `❌ Gagal: ${result.message}`, 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: `voucher_profile_${profile}` }]] }
                        }
                    );
                }
                
            } catch (err) {
                await bot.editMessageText(
                    `❌ Error: ${err.message}`, 
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: `voucher_profile_${profile}` }]] }
                    }
                );
            }
        }

        // ============================================================
        // PPP EDIT FIELD - EDIT FIELD SPESIFIK
        // ============================================================
        else if (data.startsWith('ppp_edit_field_')) {
            console.log(`[DEBUG] ppp_edit_field_ callback: ${data}`);
            
            try {
                const rest = data.replace('ppp_edit_field_', '');
                
                // Daftar field yang valid
                const validFields = ['password', 'profile', 'service', 'comment', 'localAddress', 'remoteAddress'];
                
                let secretName = '';
                let fieldName = '';
                
                // Cari field yang paling cocok di akhir string
                const sortedFields = [...validFields].sort((a, b) => b.length - a.length);
                
                for (const field of sortedFields) {
                    const suffix = '_' + field;
                    if (rest.endsWith(suffix)) {
                        secretName = rest.substring(0, rest.length - suffix.length);
                        fieldName = field;
                        break;
                    }
                }
                
                if (!fieldName) {
                    console.error(`[ERROR] Cannot parse field from: ${rest}`);
                    await bot.answerCallbackQuery(query.id, { text: '❌ Format error!' });
                    return;
                }
                
                console.log(`[DEBUG] Parsed: secretName=${secretName}, fieldName=${fieldName}`);
                
                // Ambil detail secret dari MikroTik
                const secret = await getPPPSecretDetail(secretName);
                
                if (!secret || !secret.id) { 
                    console.error(`[ERROR] Secret ${secretName} not found or no ID`);
                    await bot.editMessageText(`❌ Secret "${secretName}" tidak ditemukan.\n\nCoba tekan 🔙 Daftar Secret lalu pilih ulang.`, { 
                        chat_id: chatId, 
                        message_id: msgId,
                        reply_markup: { 
                            inline_keyboard: [
                                [{ text: '📋 Daftar Secret', callback_data: 'ppp_list_0' }],
                                [{ text: '🏠 Menu PPPoE', callback_data: 'menu_pppoe' }]
                            ]
                        }
                    }); 
                    return; 
                }
                        
                // Simpan ke wizard
                pppoeWizard.set(chatId, {
                    type: 'edit',
                    step: 'field_value',
                    secretId: secret.id,
                    secretName: secretName,
                    editField: fieldName
                });

                const fieldLabels = {
                    password: 'Password baru',
                    profile: 'Nama profile baru',
                    service: 'Service baru (any/pppoe/pptp/l2tp)',
                    comment: 'Comment baru',
                    localAddress: 'Local Address baru (contoh: 192.168.1.1)',
                    remoteAddress: 'Remote Address baru (contoh: 192.168.1.100)'
                };

                const currentValue = secret[fieldName] || '-';
                
                await bot.editMessageText(
                    `✏️ Edit *${fieldName}* untuk secret *${secretName}*\n\n` +
                    `🆔 Secret ID: \`${secret.id}\`\n` +
                    `Nilai saat ini: \`${currentValue}\`\n\n` +
                    `📝 ${fieldLabels[fieldName] || 'Nilai baru'}:\n\n` +
                    `(ketik /batal untuk membatalkan)`, 
                    {
                        chat_id: chatId, 
                        message_id: msgId, 
                        parse_mode: 'Markdown'
                    }
                );
                
            } catch (err) {
                console.error(`[ERROR] ppp_edit_field_ handler failed:`, err.message);
                await bot.editMessageText(`❌ Terjadi error: ${err.message}`, {
                    chat_id: chatId,
                    message_id: msgId,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_pppoe' }]] }
                });
            }
        }

        // TOMBOL PERPANJANG 30D
        else if (data.startsWith('ppp_extend_')) {
            const secretName = data.replace('ppp_extend_', '');
            await bot.editMessageText('⏳ Memperpanjang scheduler 30 hari...', { chat_id: chatId, message_id: msgId });
            try {
                const result = await extendScheduler(secretName, 30);
                const scheds = await getPPPSchedulers(secretName);
                const sched = scheds[0];
                const endDateStr = sched ? sched.nextRun || 'Unknown' : 'Unknown';
                
                await bot.editMessageText(
                    `✅ *BERHASIL DIPERPANJANG!*\n\n` +
                    `👤 Akun: *${secretName}*\n` +
                    `📅 Interval baru: ${result.newInterval}\n` +
                    `📆 Berlaku hingga: ${endDateStr}`, 
                    {
                        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '📋 Lihat Detail', callback_data: `ppp_detail_${secretName}` }],
                                [{ text: '🔙 Menu PPPoE', callback_data: 'menu_pppoe' }]
                            ]
                        }
                    }
                );
            } catch (err) {
                await bot.editMessageText(`❌ Gagal memperpanjang: ${err.message}`, {
                    chat_id: chatId, message_id: msgId,
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '🔙 Kembali', callback_data: `ppp_detail_${secretName}` }]
                        ]
                    }
                });
            }
        }

else if (data.startsWith('ppp_edit_field_')) {
    console.log(`[DEBUG] ppp_edit_field_ callback: ${data}`);
    try {
        // Parse dengan benar - handle underscore di nama secret
        const rest = data.replace('ppp_edit_field_', '');
        
        // Daftar field yang valid
        const validFields = ['password', 'profile', 'service', 'comment', 'localAddress', 'remoteAddress'];
        
        let secretName = '';
        let fieldName = '';
        
        // Cari field yang paling cocok di akhir string
        const sortedFields = [...validFields].sort((a, b) => b.length - a.length);
        
        for (const field of sortedFields) {
            const suffix = '_' + field;
            if (rest.endsWith(suffix)) {
                secretName = rest.substring(0, rest.length - suffix.length);
                fieldName = field;
                break;
            }
        }
        
        if (!fieldName) {
            console.error(`[ERROR] Could not parse field from: "${rest}"`);
            await bot.editMessageText('❌ Format callback tidak valid.', { 
                chat_id: chatId, 
                message_id: msgId,
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_pppoe' }]] }
            });
            return;
        }
        
        // Ambil detail secret dari MikroTik
        const secret = await getPPPSecretDetail(secretName);
        
        if (!secret || !secret.id) { 
            console.error(`[ERROR] Secret not found or no ID: "${secretName}"`);
            await bot.editMessageText(`❌ Secret "${secretName}" tidak ditemukan atau ID tidak valid.\n\nCoba tekan 🔙 Daftar Secret lalu pilih ulang.`, { 
                chat_id: chatId, 
                message_id: msgId,
                reply_markup: { 
                    inline_keyboard: [
                        [{ text: '📋 Daftar Secret', callback_data: 'ppp_list_0' }],
                        [{ text: '🏠 Menu PPPoE', callback_data: 'menu_pppoe' }]
                    ]
                }
            }); 
            return; 
        }
        
        // Simpan ke wizard
        pppoeWizard.set(chatId, {
            type: 'edit',
            step: 'field_value',
            secretId: secret.id,
            secretName: secretName,
            editField: fieldName,
            data: {}
        });

        const fieldLabels = {
            password: 'Password baru',
            profile: 'Nama profile baru',
            service: 'Service baru (any/pppoe/pptp/l2tp)',
            comment: 'Comment baru',
            localAddress: 'Local Address baru (contoh: 192.168.1.1)',
            remoteAddress: 'Remote Address baru (contoh: 192.168.1.100)'
        };

        const currentValue = secret[fieldName] || '-';
        
        await bot.editMessageText(
            `✏️ Edit *${fieldName}* untuk secret *${secretName}*\n\n` +
            `🆔 Secret ID: \`${secret.id}\`\n` +
            `Nilai saat ini: \`${currentValue}\`\n\n` +
            `📝 ${fieldLabels[fieldName] || 'Nilai baru'}:\n\n` +
            `(ketik /batal untuk membatalkan)`, 
            {
                chat_id: chatId, 
                message_id: msgId, 
                parse_mode: 'Markdown'
            }
        );
        
    } catch (err) {
        console.error(`[ERROR] ppp_edit_field_ handler failed:`, err.message);
        await bot.editMessageText(`❌ Terjadi error: ${err.message}`, {
            chat_id: chatId,
            message_id: msgId,
            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_pppoe' }]] }
        });
    }
}

        else if (data.startsWith('ppp_renew_')) {
            const secretName = data.replace('ppp_renew_', '');
            const secret = await getPPPSecretDetail(secretName);
            if (!secret) { await bot.editMessageText('❌ Secret tidak ditemukan.', { chat_id: chatId, message_id: msgId }); return; }

            pppoeWizard.set(chatId, {
                type: 'renew',
                step: 'validity',
                secretName: secretName,
                data: { mainProfile: secret.profile, fupProfile: secret.profile }
            });

            await bot.editMessageText(`🔄 *RENEW SECRET: ${secretName}*\n\nProfile saat ini: ${secret.profile}\n\n📅 Validity baru:\nMasukkan masa aktif baru (0 = NON Expired)\n\nFormat: 30d | 12w | 6m\n\n(ketik /batal untuk membatalkan)`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
            });
        }

        else if (data.startsWith('ppp_disconnect_')) {
            const secretName = data.replace('ppp_disconnect_', '');
            await bot.editMessageText('⏳ Memutus koneksi...', { chat_id: chatId, message_id: msgId });
            await disconnectPPPActive(secretName);
            await bot.editMessageText(`🔌 Koneksi *${secretName}* berhasil diputus.`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '📋 Lihat Detail', callback_data: `ppp_detail_${secretName}` }]] }
            });
        }

        else if (data.startsWith('ppp_delete_confirm_')) {
            const secretName = data.replace('ppp_delete_confirm_', '');
            await bot.editMessageText(`⚠️ *HAPUS SECRET*\n\nYakin hapus secret *${secretName}*?\n\n⚠️ Scheduler terkait juga akan dihapus!`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '🗑️ Ya, Hapus!', callback_data: `ppp_delete_do_${secretName}` },
                        { text: '❌ Batal', callback_data: `ppp_detail_${secretName}` }
                    ]]
                }
            });
        }

        else if (data.startsWith('ppp_delete_do_')) {
            const secretName = data.replace('ppp_delete_do_', '');
            await bot.editMessageText('⏳ Menghapus...', { chat_id: chatId, message_id: msgId });
            const secret = await getPPPSecretDetail(secretName);
            if (secret) {
                const scheds = await getPPPSchedulers(secretName);
                for (const s of scheds) await removeScheduler(s.id);
                await removePPPSecret(secret.id);
                await bot.editMessageText(`🗑️ Secret *${secretName}* dan schedulernya berhasil dihapus.`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', ...pppoeMenuKeyboard });
            } else {
                await bot.editMessageText(`❌ Secret tidak ditemukan.`, { chat_id: chatId, message_id: msgId, ...pppoeMenuKeyboard });
            }
        }

        else if (data === 'ppp_add_start') {
            pppoeWizard.set(chatId, { type: 'add', step: 'name', data: {} });
            await bot.editMessageText(`➕ *TAMBAH PPPoE SECRET BARU*\n\n📝 *Langkah 1/9 - Nama Secret*\nMasukkan username/nama secret PPPoE:\n\n(ketik /batal untuk membatalkan)`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
            });
        }

        else if (data === 'ppp_add_cancel') {
            pppoeWizard.delete(chatId);
            await bot.editMessageText('❌ Dibatalkan.', { chat_id: chatId, message_id: msgId, ...pppoeMenuKeyboard });
        }

        else if (data.startsWith('wiz_service_')) {
            const service = data.replace('wiz_service_', '');
            const wiz = pppoeWizard.get(chatId);
            if (!wiz || wiz.type !== 'add') return;
            wiz.data.service = service;
            wiz.step = 'mainProfile';
            pppoeWizard.set(chatId, wiz);

            let profileButtons;
            try {
                const profiles = await getPPPProfiles();
                const pBtns = profiles.map(p => ({ text: p, callback_data: `wiz_mainprofile_${p}` }));
                const rows = [];
                for (let i = 0; i < pBtns.length; i += 2) rows.push(pBtns.slice(i, i + 2));
                rows.push([{ text: '⌨️ Ketik Manual', callback_data: 'wiz_mainprofile_manual' }]);
                rows.push([{ text: '❌ Batal', callback_data: 'ppp_add_cancel' }]);
                profileButtons = { reply_markup: { inline_keyboard: rows } };
            } catch (e) {
                profileButtons = {
                    reply_markup: { inline_keyboard: [[{ text: '⌨️ Ketik Manual', callback_data: 'wiz_mainprofile_manual' }], [{ text: '❌ Batal', callback_data: 'ppp_add_cancel' }]] }
                };
            }

            await bot.editMessageText(`✅ Service: *${service}*\n\n📋 *Langkah 4/9 - Main Profile*\nPilih atau ketik Main Profile:`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', ...profileButtons
            });
        }

        else if (data.startsWith('wiz_mainprofile_')) {
            const val = data.replace('wiz_mainprofile_', '');
            const wiz = pppoeWizard.get(chatId);
            if (!wiz || wiz.type !== 'add') return;
            if (val === 'manual') {
                await bot.editMessageText(`📋 *Main Profile*\nKetik nama profile secara manual:`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
                return;
            }
            wiz.data.mainProfile = val;
            wiz.step = 'fupProfile';
            pppoeWizard.set(chatId, wiz);

            let profileButtons;
            try {
                const profiles = await getPPPProfiles();
                const pBtns = profiles.map(p => ({ text: p, callback_data: `wiz_fupprofile_${p}` }));
                const rows = [];
                for (let i = 0; i < pBtns.length; i += 2) rows.push(pBtns.slice(i, i + 2));
                rows.push([{ text: `✅ NON FUP (sama dengan Main)`, callback_data: `wiz_fupprofile_${val}` }]);
                rows.push([{ text: '❌ Batal', callback_data: 'ppp_add_cancel' }]);
                profileButtons = { reply_markup: { inline_keyboard: rows } };
            } catch (e) {
                profileButtons = {
                    reply_markup: { inline_keyboard: [[{ text: `✅ NON FUP`, callback_data: `wiz_fupprofile_${val}` }], [{ text: '❌ Batal', callback_data: 'ppp_add_cancel' }]] }
                };
            }

            await bot.editMessageText(`✅ Main Profile: *${val}*\n\n🔄 *Langkah 5/9 - FUP Profile*\nPilih FUP Profile:`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', ...profileButtons
            });
        }

        else if (data.startsWith('wiz_fupprofile_')) {
            const val = data.replace('wiz_fupprofile_', '');
            const wiz = pppoeWizard.get(chatId);
            if (!wiz || wiz.type !== 'add') return;
            wiz.data.fupProfile = val;
            wiz.step = 'validity';
            pppoeWizard.set(chatId, wiz);
            await bot.editMessageText(`✅ FUP Profile: *${val}*\n\n📅 *Langkah 6/9 - Validity*\nMasukkan masa aktif (isi 0 untuk NON Expired)\n\nFormat: w=minggu, d=hari, h=jam, m=menit\nContoh: 30d | 12w6d | 0\n\n(ketik /batal untuk membatalkan)`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
            });
        }

        else if (data === 'ppp_add_confirm') {
            const wiz = pppoeWizard.get(chatId);
            if (!wiz || wiz.type !== 'add') return;
            pppoeWizard.delete(chatId);

            await bot.editMessageText('⏳ Membuat PPPoE Secret...', { chat_id: chatId, message_id: msgId });
            try {
                await addPPPSecretWithScheduler(wiz.data);
                const validitySec = parseValidityToSeconds(wiz.data.validity);
                let endDateStr = '-';
                if (validitySec > 0 && wiz.data.startDate) {
                    try {
                        endDateStr = formatDateDisplay(calcEndDate(wiz.data.startDate, validitySec));
                    } catch (e) {}
                }
                let successMsg = `✅ *PPPoE Secret berhasil dibuat!*\n\n`;
                successMsg += `👤 Name: \`${wiz.data.name}\`\n`;
                successMsg += `🔑 Password: \`${wiz.data.password}\`\n`;
                successMsg += `📋 Main Profile: ${wiz.data.mainProfile}\n`;
                successMsg += `🔄 FUP Profile: ${wiz.data.fupProfile}\n`;
                successMsg += `📅 Validity: ${wiz.data.validity || '0'}\n`;
                successMsg += `⏳ Grace Period: ${wiz.data.gracePeriod || '0'}\n`;
                successMsg += `📆 Start: ${wiz.data.startDate}\n`;
                successMsg += `🏁 End: ${endDateStr}\n`;
                if (validitySec > 0) successMsg += `\n📅 Scheduler otomatis dibuat!`;

                await bot.editMessageText(successMsg, {
                    chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '📋 Lihat Detail', callback_data: `ppp_detail_${wiz.data.name}` }, { text: '🏠 Menu PPPoE', callback_data: 'menu_pppoe' }]] }
                });
            } catch (err) {
                await bot.editMessageText(`❌ Gagal membuat secret: ${err.message}`, { chat_id: chatId, message_id: msgId, ...pppoeMenuKeyboard });
            }
        }

        else if (data === 'menu_ppp_active') {
            await bot.editMessageText('⏳ Mengambil sesi aktif...', { chat_id: chatId, message_id: msgId });
            const sessions_ppp = await getPPPActiveSessions();
            if (sessions_ppp.length === 0) {
                await bot.editMessageText('👥 Tidak ada sesi PPPoE aktif.', {
                    chat_id: chatId, message_id: msgId,
                    reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_ppp_active' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] }
                });
                return;
            }
            let text = `👥 *PPPoE AKTIF (${sessions_ppp.length} sesi)*\n\n`;
			
                         sessions_ppp.forEach((s, i) => {
                text += `${i+1}. 👤 *${s.name}*\n`;
                text += `   🛠️ ${s.service} | 📡 ${s.address}\n`;
                text += `   📞 Caller: ${s.callerID || '-'}\n`;
                text += `   ⏱️ Uptime: ${s.uptime}\n`;
            });
            await bot.editMessageText(text, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_ppp_active' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] }
            });
        }

        // ============================================================
        // HOTSPOT MENU (ADMIN)
        // ============================================================

        else if (data === 'menu_vc') {
            await bot.editMessageText(`🎫 *BUAT VOUCHER GRATIS*\n\nPilih profile:`, { 
                chat_id: chatId, 
                message_id: msgId, 
                parse_mode: 'Markdown',
                ...adminVoucherMenuKeyboard 
            });
        }
        
        else if (data.startsWith('adminvc_')) {
            const profile = data.replace('adminvc_', '');
            await bot.editMessageText(`🎫 PROFILE: ${profile}\n💰 Harga: Rp ${calculatePrice(profile, 1).toLocaleString('id-ID')}\n\n📏 Pilih panjang kode:`, { 
                chat_id: chatId, 
                message_id: msgId, 
                ...lengthKeyboard(profile) 
            });
        }

        // ============================================================
        // CUSTOMER - BELI VOUCHER
        // ============================================================

        else if (data === 'menu_buy') {
            await bot.editMessageText(`💳 *BELI VOUCHER*\n\nPromo 10 Jam: Beli 2 hanya Rp 5.000!\n\nPilih paket:`, { 
                chat_id: chatId, 
                message_id: msgId, 
                parse_mode: 'Markdown', 
                ...priceListKeyboard 
            });
        }

        else if (data.startsWith('buy_')) {
            const profile = data.replace('buy_', '');
            const price = calculatePriceWithDiscount(profile, 1);
            const price2 = calculatePriceWithDiscount(profile, 2);
            
            let promoText = '';
            if (profile === '10jam3000') {
                promoText = `\n\n🔥 Promo: 2x hanya Rp 5.000 (Hemat Rp 1.000)`;
            }
            
            await bot.editMessageText(`💳 PROFILE: ${profile}${promoText}\n\nPilih jumlah:`, { 
                chat_id: chatId, 
                message_id: msgId, 
                ...buyQuantityKeyboard(profile) 
            });
        }

        // CUSTOM QUANTITY CUSTOMER
        else if (data.startsWith('buyqty_custom_')) {
            const profile = data.replace('buyqty_custom_', '');
            wifiPaymentWizard.set(chatId, {
                type: 'custom_qty',
                profile: profile
            });
            await bot.editMessageText(
                `⌨️ *CUSTOM JUMLAH*\n\n` +
                `Profile: ${profile}\n` +
                `Harga per voucher: Rp ${(priceList[profile] || 1000).toLocaleString('id-ID')}\n\n` +
                `Masukkan jumlah voucher yang diinginkan (1-500):`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
            return;
        }

        else if (data.startsWith('buyqty_')) {
            const parts = data.split('_');
            const profile = parts[1];
            const qty = parseInt(parts[2]);
            const total = calculatePriceWithDiscount(profile, qty);
            const deposit = userDeposits[chatId] || 0;
            
            let text = `💳 *KONFIRMASI PEMBELIAN*\n\n📋 Profile: ${profile}\n🔢 Jumlah: ${qty} voucher\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n💳 Saldo: Rp ${deposit.toLocaleString('id-ID')}\n\nPilih metode:`;
            
            const payButtons = [];
            if (deposit >= total) {
                payButtons.push([{ text: `💰 Bayar Saldo (Rp ${total.toLocaleString('id-ID')})`, callback_data: `pay_deposit_${profile}_${qty}_${total}` }]);
            }
            payButtons.push([{ text: '📱 Bayar QRIS', callback_data: `pay_qris_${profile}_${qty}_${total}` }]);
            payButtons.push([{ text: '🔙 Kembali', callback_data: `buy_${profile}` }]);
            
            await bot.editMessageText(text, { 
                chat_id: chatId, 
                message_id: msgId, 
                parse_mode: 'Markdown', 
                reply_markup: { inline_keyboard: payButtons } 
            });
        }

        else if (data.startsWith('pay_deposit_')) {
            const parts = data.split('_');
            const profile = parts[2];
            const quantity = parseInt(parts[3]);
            const total = parseInt(parts[4]);
            const deposit = userDeposits[chatId] || 0;
            
            if (deposit < total) {
                await bot.editMessageText(`❌ Saldo tidak cukup.\nSaldo: Rp ${deposit.toLocaleString('id-ID')}\nDibutuhkan: Rp ${total.toLocaleString('id-ID')}`, { 
                    chat_id: chatId, 
                    message_id: msgId, 
                    reply_markup: { inline_keyboard: [[{ text: '🏠 Menu Utama', callback_data: 'back_customer' }]] } 
                });
                pendingPayments.delete(chatId);
                return;
            }
            
            await bot.editMessageText('⏳ Membuat voucher...', { chat_id: chatId, message_id: msgId });
            const vouchers = [];
            for (let i = 0; i < quantity; i++) {
                try { const code = generateVoucher(6); await createVoucher(profile, code); vouchers.push(code); }
                catch (err) { console.error('Error creating voucher:', err); }
            }
            
            if (vouchers.length > 0) {
                userDeposits[chatId] -= total;
                saveDeposits(userDeposits);
                let out = `✅ *PEMBELIAN BERHASIL!*\n\n🎫 *Voucher Anda:*\n\n`;
                vouchers.forEach((v, i) => out += `${i+1}. \`${v}\`\n`);
                out += `\n📋 Profile: ${profile}\n💰 Dibayar: Rp ${total.toLocaleString('id-ID')}\n💳 Sisa Saldo: Rp ${userDeposits[chatId].toLocaleString('id-ID')}\n\nSelamat menikmati! 🎉`;
                await bot.editMessageText(out, { 
                    chat_id: chatId, 
                    message_id: msgId, 
                    parse_mode: 'Markdown', 
                    reply_markup: { inline_keyboard: [[{ text: '🏠 Menu Utama', callback_data: 'back_customer' }]] } 
                });
            }
            pendingPayments.delete(chatId);
        }

        else if (data.startsWith('pay_qris_')) {
            const parts = data.split('_');
            const profile = parts[2];
            const quantity = parseInt(parts[3]);
            const total = parseInt(parts[4]);
            
            pendingPayments.set(chatId, { profile, quantity, total, status: 'waiting_proof', type: 'voucher', timestamp: new Date() });
            
            let paymentText = `💳 *SILAHKAN BAYAR*\n\n📋 Profile: ${profile}\n🔢 Jumlah: ${quantity} voucher\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n\n📱 *Scan QRIS di bawah ini*\n✅ Setelah bayar, kirim bukti screenshot${qrisInfoText}`;
            
            if (QRIS_STRING) {
                try {
                    const qrPath = path.join(__dirname, `qris_${chatId}.png`);
                    await QRCode.toFile(qrPath, QRIS_STRING, { width: 400 });
                    await bot.sendPhoto(chatId, qrPath, { caption: paymentText, parse_mode: 'Markdown' });
                    fs.unlinkSync(qrPath);
                    await bot.deleteMessage(chatId, msgId).catch(() => {});
                } catch (err) {
                    await bot.editMessageText(paymentText, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
                }
            }
        }
// ============================================================
// 🎮 GAME MENU HANDLERS
// ============================================================


else if (data === 'menu_game') {
    const deposit = userDeposits[chatId] || 0;
    
    await bot.editMessageText(
        `🎮 *GAME CENTER*\n\n` +
        `💰 Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}\n\n` +
        `🃏 *BlackJack 21* - Kartu strategi\n` +
        `Pilih menu:`, 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🃏 BlackJack 21', callback_data: 'game_blackjack_start' }],
                    [{ text: '🔙 Kembali', callback_data: 'back_customer' }]
                ]
            }
        }
    );
}

else if (data === 'game_blackjack_menu' || data === 'game_blackjack_start') {
    await bot.editMessageText(
        `🃏 *BLACKJACK 21*\n\n` +
        `💡 *Cara Main:*\n` +
        `• Tujuan: Dekati 21, jangan lewat!\n` +
        `• Kartu A = 1 atau 11\n` +
        `• J, Q, K = 10\n` +
        `• Bot akan draw sampai ≥ 17\n\n` +
        `Pilih mode:`, 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: BlackjackGame.getModeKeyboard()
        }
    );
}

else if (data === 'game_mode_real') {
    const deposit = userDeposits[chatId] || 0;
    if (deposit < 2000) {
        await bot.editMessageText(
            `❌ *SALDO TIDAK CUKUP*\n\n` +
            `Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}\n` +
            `Minimum bet: Rp 2.000\n\n` +
            `Silahkan top up saldo terlebih dahulu.`, 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '💵 Top Up Saldo', callback_data: 'menu_deposit_topup' }],
                        [{ text: '🔙 Kembali', callback_data: 'game_blackjack_menu' }]
                    ]
                }
            }
        );
    } else {
        await bot.editMessageText(
            `💰 *MODE REAL MONEY*\n\n` +
            `Saldo: Rp ${deposit.toLocaleString('id-ID')}\n\n` +
            `Pilih jumlah bet:`, 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: BlackjackGame.getBetKeyboard('real')
            }
        );
    }
}

else if (data === 'game_mode_demo') {
    await bot.editMessageText(
        `🎮 *MODE DEMO*\n\n` +
        `Saldo Demo: Rp 100.000\n` +
        `Tidak mempengaruhi saldo asli\n\n` +
        `Pilih jumlah bet:`, 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: BlackjackGame.getBetKeyboard('demo')
        }
    );
}

else if (data.startsWith('game_bet_real_')) {
    const betStr = data.replace('game_bet_real_', '');
    let bet = 0;
    
    if (betStr === 'custom') {
        pppoeWizard.set(chatId, { type: 'game_bet_custom', mode: 'real' });
        await bot.editMessageText(
            `⌨️ *CUSTOM BET*\n\n` +
            `Masukkan jumlah bet (minimal Rp 2.000):\n` +
            `(ketik /batal untuk membatalkan)`, 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
            }
        );
    } else {
        bet = parseInt(betStr);
        const deposit = userDeposits[chatId] || 0;
        
        if (deposit < bet) {
            await bot.editMessageText(
                `❌ *SALDO TIDAK CUKUP*\n\n` +
                `Dibutuhkan: Rp ${bet.toLocaleString('id-ID')}\n` +
                `Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '🔙 Pilih Bet Lain', callback_data: 'game_mode_real' }],
                            [{ text: '🏠 Menu Game', callback_data: 'menu_game' }]
                        ]
                    }
                }
            );
        } else {
            // Deduct balance
            userDeposits[chatId] = deposit - bet;
            saveDeposits(depositData);
            
            // Create game
            const gameState = BlackjackGame.createGame(chatId, 'real', bet, userDeposits[chatId]);
            
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, true), 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
        }
    }
}

else if (data.startsWith('game_bet_demo_')) {
    const betStr = data.replace('game_bet_demo_', '');
    let bet = 0;
    
    if (betStr === 'custom') {
        pppoeWizard.set(chatId, { type: 'game_bet_custom', mode: 'demo' });
        await bot.editMessageText(
            `⌨️ *CUSTOM BET DEMO*\n\n` +
            `Masukkan jumlah bet (minimal Rp 2.000, maksimal Rp 100.000):\n` +
            `(ketik /batal untuk membatalkan)`, 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
            }
        );
    } else {
        bet = parseInt(betStr);
        
        // Create demo game
        const gameState = BlackjackGame.createGame(chatId, 'demo', bet, 100000);
        
        await bot.editMessageText(
            BlackjackGame.formatGameScreen(gameState, true), 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: BlackjackGame.getGameKeyboard(gameState)
            }
        );
    }
}

else if (data === 'game_hit') {
    const result = BlackjackGame.handleHit(chatId);
    
    if (result.error) {
        await bot.answerCallbackQuery(query.id, { text: result.error });
    } else {
        const gameState = result.gameState;
        
        if (gameState.status === 'finished') {
            // Player busted
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, false), 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
            
            // Clear game state after delay
            setTimeout(() => {
                BlackjackGame.clearUserGameState(chatId);
            }, 30000);
        } else {
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, true), 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
        }
    }
}

else if (data === 'game_stand') {
    const gameState = BlackjackGame.getUserGameState(chatId);
    if (!gameState || gameState.status !== 'playing') {
        await bot.answerCallbackQuery(query.id, { text: 'Game tidak aktif!' });
        return;
    }
    
    // Show "Bot thinking..."
    await bot.editMessageText(
        BlackjackGame.formatGameScreen(gameState, true) + '\n\n🤖 *Bot sedang bermain...*', 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown'
        }
    );
    
    // Bot plays with callback for updates
    const botResult = await BlackjackGame.handleStand(chatId, async (update) => {
        if (update.type === 'bot_draw') {
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, true) + 
                `\n\n🤖 Bot mengambil kartu... ${update.card.value}${update.card.suit}`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
        }
    });
    
    if (botResult.error) {
        await bot.answerCallbackQuery(query.id, { text: botResult.error });
    } else {
        const finalState = botResult.gameState;
        
        // Handle winnings
        if (finalState.mode === 'real' && finalState.result === 'win') {
            userDeposits[chatId] = (userDeposits[chatId] || 0) + finalState.winnings;
            saveDeposits(depositData);
        }
        
        await bot.editMessageText(
            BlackjackGame.formatGameScreen(finalState, false), 
            {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: BlackjackGame.getGameKeyboard(finalState)
            }
        );
        
        // Clear game state after delay
        setTimeout(() => {
            BlackjackGame.clearUserGameState(chatId);
        }, 30000);
    }
}

else if (data === 'game_double') {
    const result = BlackjackGame.handleDouble(chatId);
    
    if (result.error) {
        await bot.answerCallbackQuery(query.id, { text: result.error });
    } else {
        const gameState = result.gameState;
        
        if (result.autoFinish) {
            // Player busted after double
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, false), 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(gameState)
                }
            );
            
            setTimeout(() => {
                BlackjackGame.clearUserGameState(chatId);
            }, 30000);
        } else {
            // Show updated hand, then auto-resolve
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(gameState, true) + '\n\n🤖 *Bot sedang bermain...*', 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
            
            const botResult = await BlackjackGame.handleStand(chatId, async (update) => {
                if (update.type === 'bot_draw') {
                    await bot.editMessageText(
                        BlackjackGame.formatGameScreen(gameState, true) + 
                        `\n\n🤖 Bot mengambil kartu... ${update.card.value}${update.card.suit}`, 
                        {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'Markdown'
                        }
                    );
                }
            });
            
            const finalState = botResult.gameState;
            
            // Handle winnings for double
            if (finalState.mode === 'real' && finalState.result === 'win') {
                userDeposits[chatId] = (userDeposits[chatId] || 0) + finalState.winnings;
                saveDeposits(depositData);
            }
            
            await bot.editMessageText(
                BlackjackGame.formatGameScreen(finalState, false), 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: BlackjackGame.getGameKeyboard(finalState)
                }
            );
            
            setTimeout(() => {
                BlackjackGame.clearUserGameState(chatId);
            }, 30000);
        }
    }
}

else if (data === 'game_cancel') {
    const gameState = BlackjackGame.cancelGame(chatId);
    
    if (gameState && gameState.mode === 'real') {
        // Return bet
        userDeposits[chatId] = (userDeposits[chatId] || 0) + gameState.bet;
        saveDeposits(depositData);
    }
    
    await bot.editMessageText(
        `❌ *GAME DIBATALKAN*\n\n` +
        `Bet dikembalikan: Rp ${(gameState ? gameState.bet : 0).toLocaleString('id-ID')}\n` +
        `Saldo sekarang: Rp ${(userDeposits[chatId] || 0).toLocaleString('id-ID')}`, 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🎮 Main Lagi', callback_data: 'game_blackjack_menu' }],
                    [{ text: '🏠 Menu Utama', callback_data: 'back_customer' }]
                ]
            }
        }
    );
    
    BlackjackGame.clearUserGameState(chatId);
}

else if (data === 'bj_help') {
    await bot.editMessageText(
        `📖 *CARA MAIN BLACKJACK*\n\n` +
        `🎯 *Tujuan:*\n` +
        `Dapatkan nilai kartu mendekati 21\n` +
        `Jika > 21 = BUST (kalah)\n\n` +
        `🃏 *Nilai Kartu:*\n` +
        `A = 1 atau 11 (fleksibel)\n` +
        `J, Q, K = 10\n` +
        `2-10 = sesuai angka\n\n` +
        `🎮 *Aksi:*\n` +
        `🃏 Tambah (Hit) = Ambil kartu\n` +
        `✋ Tahan (Stand) = Selesai, bot main\n` +
        `💎 Double = Bet 2x, 1 kartu saja\n\n` +
        `🤖 *Bot:*\n` +
        `Draw otomatis jika < 17\n` +
        `Stop jika ≥ 17\n\n` +
        `💰 *Hadiah:*\n` +
        `Menang = 2x bet\n` +
        `Blackjack = 2.5x bet\n` +
        `Seri = bet kembali`, 
        {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🎮 Mulai Main', callback_data: 'game_blackjack_start' }],
                    [{ text: '🔙 Kembali', callback_data: 'menu_game' }]
                ]
            }
        }
    );
}
        // ============================================================
        // CUSTOMER - CEK SALDO
        // ============================================================
        else if (data === 'menu_deposit' || data === 'menu_deposit_check') {
            const deposit = userDeposits[chatId] || 0;
            await bot.editMessageText(`💰 *SALDO ANDA*\n\nSaldo saat ini: Rp ${deposit.toLocaleString('id-ID')}\n\nGunakan saldo untuk pembelian voucher lebih cepat!`, {
                chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '💵 Top Up Saldo', callback_data: 'menu_deposit_topup' }], [{ text: '🔙 Kembali', callback_data: 'back_customer' }]] }
            });
        }

        else if (data === 'menu_deposit_topup') {
            await bot.editMessageText(`💵 *TOP UP SALDO*\n\nPilih nominal:\n\nSaldo digunakan untuk pembelian voucher instan.`, { 
                chat_id: chatId, 
                message_id: msgId, 
                parse_mode: 'Markdown', 
                ...depositKeyboard 
            });
        }

        else if (data.startsWith('deposit_')) {
            const amount = parseInt(data.replace('deposit_', ''));
            pendingPayments.set(chatId, { type: 'deposit', amount, status: 'waiting_proof', timestamp: new Date() });
            
            let text = `💵 *TOP UP SALDO*\n\nNominal: Rp ${amount.toLocaleString('id-ID')}\n\n📱 Silahkan transfer ke QRIS di bawah ini${qrisInfoText}\n\n✅ Kirim bukti pembayaran ke sini setelah transfer`;
            
            if (QRIS_STRING) {
                try {
                    const qrPath = path.join(__dirname, `qris_deposit_${chatId}.png`);
                    await QRCode.toFile(qrPath, QRIS_STRING, { width: 400 });
                    await bot.sendPhoto(chatId, qrPath, { caption: text, parse_mode: 'Markdown' });
                    fs.unlinkSync(qrPath);
                    await bot.deleteMessage(chatId, msgId).catch(() => {});
                } catch (err) {
                    await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
                }
            }
        }

        // ============================================================
        // BAYAR WIFI (CUSTOMER) - DENGAN PAGINATION
        // ============================================================
        else if (data === 'menu_pay_wifi') {
            await bot.editMessageText(`📶 *BAYAR WIFI*\n\nPilih akun wifi Anda:`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '🔍 Cari Akun Saya', callback_data: 'wifi_search' }],
                        [{ text: '📋 Lihat Semua Akun', callback_data: 'wifi_list_all' }],
                        [{ text: '🔙 Kembali', callback_data: 'back_customer' }]
                    ]
                }
            });
        }
        
        else if (data === 'wifi_search') {
            wifiPaymentWizard.set(chatId, { type: 'search', step: 'search' });
            await bot.editMessageText(`🔍 *CARI AKUN WIFI*\n\nSiapa namamu? Contoh: tador\n\n(ketik /batal untuk membatalkan)`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
            });
        }
        
        else if (data === 'wifi_list_all') {
            await bot.editMessageText('⏳ Mengambil daftar akun...', { chat_id: chatId, message_id: msgId });
            try {
                const secrets = await getPPPSecrets();
                if (secrets.length === 0) {
                    await bot.editMessageText('📋 Tidak ada akun tersedia.', { chat_id: chatId, message_id: msgId, ...customerMenuKeyboard });
                    return;
                }
                
                // Simpan ke wizard untuk pagination
                wifiPaymentWizard.set(chatId, { 
                    type: 'select_account', 
                    secrets: secrets.slice(0, 100),
                    page: 0,
                    step: 'select' 
                });
                
                await showWifiAccountList(chatId, 0, msgId);
                
            } catch (err) {
                await bot.editMessageText(`❌ Error: ${err.message}`, { chat_id: chatId, message_id: msgId, ...customerMenuKeyboard });
            }
        }
        
        // Pagination untuk customer wifi list
        else if (data.startsWith('wifi_page_')) {
            const page = parseInt(data.replace('wifi_page_', ''));
            const wiz = wifiPaymentWizard.get(chatId);
            if (wiz) {
                wiz.page = page;
                wifiPaymentWizard.set(chatId, wiz);
                await showWifiAccountList(chatId, page, msgId);
            }
        }
        
        else if (data.startsWith('wifi_select_')) {
            const secretName = data.replace('wifi_select_', '');
            wifiPaymentWizard.delete(chatId);
            
            await bot.editMessageText('⏳ Mengambil info akun...', { chat_id: chatId, message_id: msgId });
            
            try {
                const secret = await getPPPSecretDetail(secretName);
                if (!secret) {
                    await bot.editMessageText('❌ Akun tidak ditemukan.', { chat_id: chatId, message_id: msgId, ...customerMenuKeyboard });
                    return;
                }
                
                const scheds = await getPPPSchedulers(secretName);
                const sched = scheds.length > 0 ? scheds[0] : null;
                
                let price = 0;
                let packageName = '';
                const profileLower = secret.profile.toLowerCase();
                if (profileLower.includes('10mbps') || profileLower.includes('10m')) {
                    price = wifiPriceList['10mbps'];
                    packageName = '10 Mbps';
                } else if (profileLower.includes('20mbps') || profileLower.includes('20m')) {
                    price = wifiPriceList['20mbps'];
                    packageName = '20 Mbps';
                } else if (profileLower.includes('40mbps') || profileLower.includes('40m')) {
                    price = wifiPriceList['40mbps'];
                    packageName = '40 Mbps';
                } else {
                    price = 0;
                    packageName = secret.profile;
                }
                
                let expiredText = 'Tidak ada (NON Expired)';
                let isNearExpired = false;
                if (sched && sched.nextRun) {
                    const nextRun = new Date(sched.nextRun);
                    const now = new Date();
                    const diffDays = Math.ceil((nextRun - now) / (1000 * 60 * 60 * 24));
                    
                    if (diffDays <= 7 && diffDays > 0) {
                        expiredText = `*${sched.nextRun}* ⚠️ (tinggal ${diffDays} hari)`;
                        isNearExpired = true;
                    } else if (diffDays <= 0) {
                        expiredText = `*${sched.nextRun}* 🔴 (SUDAH EXPIRED)`;
                    } else {
                        expiredText = sched.nextRun;
                    }
                }
                
                // HAPUS Download/Upload
                let infoText = `📶 *INFO AKUN WIFI*\n\n`;
                infoText += `👤 Nama: *${secret.name}*\n`;
                infoText += `📡 IP: ${secret.remoteAddress || 'Not connected'}\n`;
                infoText += `📦 Paket: ${packageName}\n`;
                infoText += `📅 Kadaluarsa: ${expiredText}\n`;
                infoText += `💰 Harga/Bulan: Rp ${price.toLocaleString('id-ID')}\n\n`;
                
                if (isNearExpired) {
                    infoText += `⚠️ *PERINGATAN:* Masa aktif hampir habis!\nSegera perpanjang untuk menghindari isolir.\n\n`;
                }
                
                wifiPaymentWizard.set(chatId, {
                    type: 'payment_ready',
                    secretName: secretName,
                    price: price,
                    packageName: packageName
                });
                
                const payButtons = [];
                const deposit = userDeposits[chatId] || 0;
                if (deposit >= price && price > 0) {
                    payButtons.push([{ text: `💰 Bayar Saldo (Rp ${price.toLocaleString('id-ID')})`, callback_data: `wifi_pay_deposit_${secretName}_${price}` }]);
                }
                if (price > 0) {
                    payButtons.push([{ text: '📱 Bayar QRIS', callback_data: `wifi_pay_qris_${secretName}_${price}` }]);
                }
                payButtons.push([{ text: '🔙 Kembali', callback_data: 'menu_pay_wifi' }]);
                
                await bot.editMessageText(infoText, {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: payButtons }
                });
                
            } catch (err) {
                await bot.editMessageText(`❌ Error: ${err.message}`, { chat_id: chatId, message_id: msgId, ...customerMenuKeyboard });
            }
        }
        
        else if (data.startsWith('wifi_pay_deposit_')) {
            const parts = data.split('_');
            const secretName = parts[3];
            const price = parseInt(parts[4]);
            const deposit = userDeposits[chatId] || 0;
            
            if (deposit < price) {
                await bot.editMessageText(`❌ Saldo tidak cukup.\nSaldo: Rp ${deposit.toLocaleString('id-ID')}\nDibutuhkan: Rp ${price.toLocaleString('id-ID')}`, { 
                    chat_id: chatId, 
                    message_id: msgId, 
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: `wifi_select_${secretName}` }]] } 
                });
                return;
            }
            
            await bot.editMessageText('⏳ Memproses pembayaran...', { chat_id: chatId, message_id: msgId });
            
            try {
                const result = await extendScheduler(secretName, 30);
                userDeposits[chatId] -= price;
                saveDeposits(userDeposits);
                
                const scheds = await getPPPSchedulers(secretName);
                const sched = scheds[0];
                const endDateStr = sched ? sched.nextRun || 'Unknown' : 'Unknown';
                
                await bot.editMessageText(
                    `✅ *TERIMA KASIH!*\n\n` +
                    `Terima kasih atas pembayaran Anda sebesar Rp ${price.toLocaleString('id-ID')} telah kami terima.\n` +
                    `Semoga puas dengan layanan kami.\n\n` +
                    `👤 Untuk akun *${secretName}* sudah diperpanjang 30 hari.\n` +
                    `📅 Masa aktif hingga: ${endDateStr}\n` +
                    `💳 Sisa Saldo: Rp ${userDeposits[chatId].toLocaleString('id-ID')}\n\n` +
                    `Terima kasih 🙏`, 
                    { 
                        chat_id: chatId, 
                        message_id: msgId,
                        parse_mode: 'Markdown',
                        reply_markup: { inline_keyboard: [[{ text: '🏠 HOME', callback_data: 'back_customer' }]] }
                    }
                );
                
            } catch (err) {
                await bot.editMessageText(`❌ Gagal memperpanjang: ${err.message}`, { 
                    chat_id: chatId, 
                    message_id: msgId,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: `wifi_select_${secretName}` }]] }
                });
            }
        }
        
        else if (data.startsWith('wifi_pay_qris_')) {
            const parts = data.split('_');
            const secretName = parts[3];
            const price = parseInt(parts[4]);
            
            let packageName = '';
            try {
                const secret = await getPPPSecretDetail(secretName);
                if (secret.profile.toLowerCase().includes('10mb')) packageName = '10 Mbps';
                else if (secret.profile.toLowerCase().includes('20mb')) packageName = '20 Mbps';
                else if (secret.profile.toLowerCase().includes('40mb')) packageName = '40 Mbps';
                else packageName = secret.profile;
            } catch (e) {
                packageName = 'Unknown';
            }
            
            pendingPayments.set(chatId, { 
                type: 'wifi_payment', 
                secretName: secretName,
                price: price,
                packageName: packageName,
                status: 'waiting_proof', 
                timestamp: new Date() 
            });
            
            let paymentText = `💳 *PEMBAYARAN WIFI*\n\n👤 Akun: ${secretName}\n📦 Paket: ${packageName}\n💰 Harga: Rp ${price.toLocaleString('id-ID')}\n\n📱 *Scan QRIS di bawah ini*${qrisInfoText}\n\n✅ Setelah bayar, kirim bukti screenshot ke sini`;
            
            if (QRIS_STRING) {
                try {
                    const qrPath = path.join(__dirname, `qris_wifi_${chatId}.png`);
                    await QRCode.toFile(qrPath, QRIS_STRING, { width: 400 });
                    await bot.sendPhoto(chatId, qrPath, { caption: paymentText, parse_mode: 'Markdown' });
                    fs.unlinkSync(qrPath);
                    await bot.deleteMessage(chatId, msgId).catch(() => {});
                } catch (err) {
                    await bot.editMessageText(paymentText, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
                }
            }
        }

        // ============================================================
        // STATUS & TRAFFIC
        // ============================================================
        else if (data === 'menu_status') {
            await bot.answerCallbackQuery(query.id, { text: '⏳ Loading...' });
            try {
                const status = await getMikroTikStatus();
                const freeMemMB = Math.round(parseInt(status.memory) / 1024 / 1024);
                const totalMemMB = Math.round(parseInt(status.totalMemory) / 1024 / 1024);
                const usedMemMB = totalMemMB - freeMemMB;
                const memPercent = Math.round((usedMemMB / totalMemMB) * 100);
                
                let text = `📡 STATUS MIKROTIK\n\n`;
                text += `🖥️ Board: ${status.boardName}\n`;
                text += `🔄 Version: ${status.version}\n`;
                text += `⏱️ Uptime: ${status.uptime}\n\n`;
                text += `📊 CPU: ${status.cpu}%\n`;
                text += `💾 Memory: ${usedMemMB}MB / ${totalMemMB}MB (${memPercent}%)`;
                if (status.temperature !== 'N/A') text += `\n🌡️ Suhu: ${status.temperature}°C`;
                
                // Add interface traffic
                text += `\n\n🌐 INTERFACE TRAFFIC\n`;
                if (status.interfaces && status.interfaces.length > 0) {
                    status.interfaces.forEach(iface => {
                        const rxMbps = (parseInt(iface.rxRate) / 1000000).toFixed(2);
                        const txMbps = (parseInt(iface.txRate) / 1000000).toFixed(2);
                        text += `📡 ${iface.name}\n   ⬇️ ${rxMbps} Mbps | ⬆️ ${txMbps} Mbps\n`;
                    });
                } else {
                    text += `   Tidak ada data interface\n`;
                }
                
                await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_status' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] } });
            } catch (err) {
                await bot.editMessageText(`❌ Gagal: ${err.message}`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
            }
        }

        else if (data === 'menu_online') {
            await bot.answerCallbackQuery(query.id, { text: '⏳ Loading...' });
            try {
                const users = await getOnlineUsers();
                if (users.length === 0) {
                    await bot.editMessageText('👥 TIDAK ADA USER ONLINE', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_online' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] } });
                } else {
                    let text = `👥 USER HOTSPOT ONLINE (${users.length} user)\n\n`;
                    users.forEach((u, i) => {
                        // Fix: bytesIn = download, bytesOut = upload
                        const bytesIn = formatBytes(u.bytesIn); // Download
                        const bytesOut = formatBytes(u.bytesOut); // Upload
                        text += `${i+1}. 👤 ${u.user}\n   📱 IP: ${u.ip} | ⏱️ ${u.uptime}\n   📊 ⬇️${bytesIn} ⬆️${bytesOut}\n\n`;
                    });
                    await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_online' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] } });
                }
            } catch (err) {
                await bot.editMessageText(`❌ Gagal: ${err.message}`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
            }
        }

        else if (data === 'menu_traffic') {
            await bot.answerCallbackQuery(query.id, { text: '⏳ Loading...' });
            try {
                const [ifaceStats, queueStats] = await Promise.all([getInterfaceStats(), getQueueStats()]);
                let text = `📊 TRAFFIC MONITORING\n\n`;
                text += `🌐 INTERFACE TRAFFIC\n`;
                if (ifaceStats.length > 0) {
                    ifaceStats.forEach(iface => {
                        const rxMbps = (parseInt(iface.rxRate) / 1000000).toFixed(2);
                        const txMbps = (parseInt(iface.txRate) / 1000000).toFixed(2);
                        text += `📡 ${iface.name}\n   ⬇️ ${rxMbps} Mbps | ⬆️ ${txMbps} Mbps\n`;
                    });
                } else { text += `   Tidak ada data interface\n`; }
                text += `\n📋 QUEUE STATS\n`;
                if (queueStats.length > 0) {
                    queueStats.forEach(queue => {
                        const rates = queue.rate.split('/');
                        const rxRate = formatMbps(rates[0]);
                        const txRate = formatMbps(rates[1]);
                        text += `📊 ${queue.name}\n   ⬇️ ${rxRate} | ⬆️ ${txRate} | Limit: ${queue.maxLimit}\n`;
                    });
                } else { text += `   Tidak ada data queue\n`; }
                
                await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'menu_traffic' }, { text: '🔙 Kembali', callback_data: 'back_main' }]] } });
            } catch (err) {
                await bot.editMessageText(`❌ Gagal: ${err.message}`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
            }
        }

        else if (data === 'menu_profiles') {
            const profiles = await getHotspotProfiles();
            let text = '📋 PROFILE HOTSPOT:\n\n';
            profiles.forEach(p => { text += `• ${p} - Rp ${calculatePrice(p, 1).toLocaleString('id-ID')}\n`; });
            await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
        }

        else if (data === 'menu_help') {
            await bot.editMessageText(
`❓ BANTUAN ADMIN

🎫 Buat Voucher = Buat voucher hotspot gratis
🌐 PPPoE Secret = Manajemen user PPPoE + Scheduler
👥 PPPoE Online = Lihat sesi PPPoE aktif
📡 Status Router = Monitor CPU/RAM + Interface
👥 Hotspot Online = Lihat user hotspot aktif
📊 Traffic = Interface + Queue (Mbps)
💰 Global Keuangan = Lihat & kelola saldo semua user

📅 PPPoE Scheduler:
• Validity = Masa aktif, setelah habis masuk FUP
• Grace Period = Masa tenggang sebelum disabled
• NON FUP = FUP Profile = Main Profile
• NON Expired = Validity 0`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
        }

        else if (data === 'menu_help_customer') {
            await bot.editMessageText(
`❓ BANTUAN

💳 Beli Voucher = Pilih paket dan bayar
💰 Cek Saldo = Lihat saldo Anda
💵 Top Up Saldo = Isi saldo via QRIS
📶 Bayar Wifi = Perpanjang masa aktif PPPoE

📱 Cara Pembelian:
1. Pilih "Beli Voucher" atau "Bayar Wifi"
2. Pilih paket/akun
3. Pilih jumlah (Promo 10 Jam: 2x Rp 5.000)
4. Bayar via QRIS atau Saldo
5. Kirim bukti pembayaran
6. Tunggu konfirmasi admin
7. Voucher/Perpanjangan aktif

💳 QRIS Manual:
Dana: 085172207018
A/N: Ervita Jini Sintia`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_customer' }]] } });
        }

        // Voucher creation flow (Admin) - TAMBAH CUSTOM
        else if (data.startsWith('len_')) {
            const parts = data.split('_');
            const profile = parts[1];
            const length = parts[2];
            
            // FIX BUG: Check if message content would be the same
            const currentText = query.message.text;
            const newText = `🎫 PROFILE: ${profile}\n📏 PANJANG: ${length}\n\n🔢 Pilih jumlah:`;
            
            if (currentText === newText) {
                // Just update keyboard without changing text
                await bot.editMessageReplyMarkup(quantityKeyboard(profile, length).reply_markup, {
                    chat_id: chatId,
                    message_id: msgId
                });
            } else {
                await bot.editMessageText(newText, { 
                    chat_id: chatId, 
                    message_id: msgId, 
                    ...quantityKeyboard(profile, length) 
                });
            }
        }
        
        // CUSTOM QUANTITY ADMIN
        else if (data.startsWith('qty_custom_')) {
            const parts = data.split('_');
            const profile = parts[2];
            const length = parts[3];
            
            pppoeWizard.set(chatId, {
                type: 'custom_qty',
                profile: profile,
                length: length
            });
            
            await bot.editMessageText(
                `⌨️ *CUSTOM JUMLAH*\n\n` +
                `Profile: ${profile}\n` +
                `Panjang: ${length}\n` +
                `Harga per voucher: Rp ${(priceList[profile] || 1000).toLocaleString('id-ID')}\n\n` +
                `Masukkan jumlah voucher yang diinginkan (1-1000):`, 
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }
            );
            return;
        }
        
        else if (data.startsWith('qty_')) {
            const parts = data.split('_');
            const total = calculatePrice(parts[1], parseInt(parts[3]));
            await bot.editMessageText(`🎫 KONFIRMASI\n\n📋 Profile: ${parts[1]}\n📏 Panjang: ${parts[2]}\n📊 Jumlah: ${parts[3]}\n💰 Total: Rp ${total.toLocaleString('id-ID')}\n\nBuat sekarang?`, { chat_id: chatId, message_id: msgId, ...confirmKeyboard(parts[1], parts[2], parts[3]) });
        }
        else if (data.startsWith('confirm_')) {
            const parts = data.split('_');
            const profile = parts[1], length = parseInt(parts[2]), quantity = parseInt(parts[3]);
            await bot.editMessageText('⏳ Membuat voucher...', { chat_id: chatId, message_id: msgId });
            const vouchers = [], errors = [];
            for (let i = 0; i < quantity; i++) {
                try { const code = generateVoucher(length); await createVoucher(profile, code); vouchers.push(code); }
                catch (err) { errors.push(err.message); }
            }
            if (vouchers.length === 0) {
                await bot.editMessageText(`❌ Gagal! ${errors[0]}`, { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] } });
                return;
            }
            const totalPrice = calculatePrice(profile, vouchers.length);
            let output = `✅ VOUCHER BERHASIL\n\n📋 Profile: ${profile}\n📊 Jumlah: ${vouchers.length}\n💰 Total: Rp ${totalPrice.toLocaleString('id-ID')}\n\n🎫 Daftar:\n\`\`\`\n`;
            vouchers.forEach((v, i) => output += `${i+1}. ${v} = ${v}\n`);
            output += `\`\`\``;
            await bot.editMessageText(output, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🎫 Buat Lagi', callback_data: 'menu_vc' }, { text: '🏠 Menu', callback_data: 'back_main' }]] } });
        }

        // 🔙 NAVIGASI
        else if (data === 'back_main') {
            await bot.editMessageText(`🔥 BOT ADMIN MIKROTIK\n\nPilih menu:`, { chat_id: chatId, message_id: msgId, ...mainMenuKeyboard });
        }
        else if (data === 'back_customer') {
            const deposit = userDeposits[chatId] || 0;
            let text = `💳 DAFTAR HARGA VOUCHER WIFI\n\n⏰ 10 Jam - Rp 3.000 (Promo 2x Rp 5.000)\n📅 2 Hari - Rp 6.000\n📆 1 Minggu - Rp 15.000\n🗓️ 1 Bulan - Rp 50.000\n\n💰 Saldo Anda: Rp ${deposit.toLocaleString('id-ID')}\n\nSilahkan pilih menu:`;
            await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...customerMenuKeyboard });
        }
        else if (data === 'back_vc') {
            await bot.editMessageText(`🎫 *BUAT VOUCHER*\n\nPilih profile:`, { chat_id: chatId, message_id: msgId, ...adminVoucherMenuKeyboard });
        }
        else if (data.startsWith('back_len_')) {
            const profile = data.replace('back_len_', '');
            await bot.editMessageText(`🎫 PROFILE: ${profile}\n💰 Harga: Rp ${calculatePrice(profile, 1).toLocaleString('id-ID')}\n\n📏 Pilih panjang:`, { chat_id: chatId, message_id: msgId, ...lengthKeyboard(profile) });
        }

    } catch (err) {
        console.error(`[${new Date().toISOString()}] ❌ Error:`, err.message);
        try { await bot.answerCallbackQuery(query.id, { text: '❌ Error!' }); } catch (e) {}
        try {
            // Check if error is "message is not modified"
            if (err.message && err.message.includes('message is not modified')) {
                // Ignore this error silently
                return;
            }
            await bot.editMessageText(`❌ Terjadi error: ${err.message}`, {
                chat_id: chatId, message_id: msgId,
                reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'back_main' }]] }
            });
        } catch (e) {}
    }
});

// 🛑 Error handlers
bot.on('polling_error', (err) => console.error(`[${new Date().toISOString()}] 🛑 Polling:`, err.message));
bot.on('error', (err) => console.error(`[${new Date().toISOString()}] 🛑 Bot:`, err.message));

console.log(`[${new Date().toISOString()}] 🤖 Bot berjalan...`);
console.log(`[${new Date().toISOString()}] 🔐 Password: ${BOT_PASSWORD}`);
console.log(`[${new Date().toISOString()}] 💳 QRIS: ${QRIS_STRING ? 'Aktif' : 'Belum set'}`);
console.log(`[${new Date().toISOString()}] 👤 Admin Chat ID: ${ADMIN_CHAT_ID || 'Belum set'}`);


// ============================================================
// 📦 MODULE EXPORTS FOR SERVER INTEGRATION  (TAMBAHAN BARU)
// ============================================================

module.exports = {
    // Bot instance
    bot,
    BlackjackGame,
    // Configuration
    BOT_PASSWORD,
    QRIS_STRING,
    ADMIN_CHAT_ID,
    priceList,
    wifiPriceList,
    customerPriceList,
    
    // MikroTik Functions
    getMikroTikStatus,
    getOnlineUsers,
    getInterfaceStats,
    getQueueStats,
    getHotspotProfiles,
    createVoucher,
    generateVoucher,
    generateComment,
    
    // Voucher List Functions (BARU)
    getHotspotUsers,
    getHotspotUsersByProfile,
    getHotspotUsersByComment,
    removeHotspotUsersByComment,
    getUniqueProfilesFromUsers,
    getCommentGroups,

    
    
    // PPPoE Functions
    getPPPProfiles,
    getPPPSecrets,
    getPPPSecretDetail,
    getPPPActiveSessions,
    getPPPSchedulers,
    getPPPUsageStats,
    addPPPSecret,
    addPPPSecretWithScheduler,
    editPPPSecret,
    removePPPSecret,
    disconnectPPPActive,
    removeScheduler,
    setSchedulerDisabled,
    renewPPPSecret,
    extendScheduler,
    
    // Utility Functions
    formatBytes,
    formatMbps,
    parseValidityToSeconds,
    secondsToInterval,
    calcEndDate,
    formatDateMT,
    formatDateDisplay,
    calculatePrice,
    calculatePriceWithDiscount,
    
    // Deposit & Finance Functions
    getUserBalance,
    addUserBalance,
    deductUserBalance,
    getFinanceSummary,
    getAllUsersWithBalance,
    loadDeposits,
    saveDeposits,
    
    // Notification Functions
    notifyAdmin,
    notifyLogin,
    notifyVoucherCreated,
    notifyTopUp,
    notifyPayment,
    notifyPPPRenew
};