async function main(args) {
    const TELEGRAM_BOT_TOKEN = args.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
    const TELEGRAM_CHAT_ID = args.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
    
    const rawIds = (args.EXTENSION_IDS || process.env.EXTENSION_IDS || '');
    const EXTENSION_IDS = rawIds
        .replace(/["'`]/g, '')
        .split(',')
        .map(id => id.trim())
        .filter(Boolean);
    
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || EXTENSION_IDS.length === 0) {
        return { 
            statusCode: 400, 
            body: JSON.stringify({ error: 'Missing credentials or extension IDs' }) 
        };
    }

    try {
        // Запрашиваем расширения параллельно, чтобы не растягивать время работы функции
        const stats = (await Promise.all(EXTENSION_IDS.map(id => scrapeExtensionStats(id))))
            .filter(Boolean);

        // Расширения без данных о пользователях — в конце списка
        stats.sort((a, b) => {
            if (a.users === null && b.users === null) return 0;
            if (a.users === null) return 1;
            if (b.users === null) return -1;
            return b.users - a.users;
        });
        
        const message = formatChromeStatsMessage(stats);
        await sendTelegramMessage(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, message);

        return {
            statusCode: 200,
            body: JSON.stringify({ success: true, stats: stats })
        };

    } catch (error) {
        console.error('Error:', error.message);
        
        try {
            await sendTelegramMessage(
                TELEGRAM_BOT_TOKEN, 
                TELEGRAM_CHAT_ID, 
                `❌ Chrome stats error: ${error.message}`
            );
        } catch (e) {
            console.error('Telegram error:', e);
        }

        return {
            statusCode: 500,
            body: JSON.stringify({ success: false, error: error.message })
        };
    }
}

// Стор иногда отдаёт вместо страницы расширения пустую оболочку
// (<title>Chrome Web Store</title>, ни названия, ни бейджа с пользователями),
// поэтому делаем несколько попыток, пока не получим количество пользователей.
const MAX_FETCH_ATTEMPTS = 4;
const RETRY_DELAY_MS = 300;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// "49", "1,234", "8.3K", "7M", "1.5B+" -> число
function parseCount(text) {
    const match = String(text).match(/([\d.,]+)\s*([KMB])?/i);
    if (!match) return null;

    let value = parseFloat(match[1].replace(/,/g, ''));
    if (Number.isNaN(value)) return null;

    const suffix = (match[2] || '').toUpperCase();
    if (suffix === 'K') value *= 1e3;
    else if (suffix === 'M') value *= 1e6;
    else if (suffix === 'B') value *= 1e9;

    return Math.round(value);
}

async function fetchExtensionPage(extensionId) {
    const oldUrl = `https://chrome.google.com/webstore/detail/${extensionId}`;
    const response = await fetch(oldUrl, {
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'text/html',
            'Accept-Language': 'en-US,en;q=0.9',
        }
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const html = await response.text();

    const page = {
        id: extensionId,
        name: extensionId,
        users: null,
        rating: 0,
        ratingCount: 0,
    };

    // Название
    const titleMatch = html.match(/<title>([^<]*)<\/title>/);
    if (titleMatch) {
        let title = titleMatch[1]
            .replace(/\s*-\s*Chrome Web Store\s*$/, '')
            .replace(/^Chrome Web Store\s*-\s*/, '')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .trim();

        if (title && title !== 'Chrome Web Store') {
            page.name = title;
        }
    }

    // Пользователи
    // Актуальная разметка: число и подпись лежат в разных <span>:
    // <div class="x5MnV"><span class="MH16jb">49</span><span class="OPaHCf">users</span></div>
    // Крупные значения стор сокращает: "8.3K", "7M".
    const userMatch = html.match(/>([\d.,]+\s*[KMB]?\+?)\s*<\/span>\s*<span[^>]*>\s*users?\s*<\/span>/i) ||
                      html.match(/>(\d[\d,]*)\+?\s*users?</i) ||
                      html.match(/([\d.,]+\s*[KMB]?\+?)\s*users?\b/i);
    if (userMatch) {
        page.users = parseCount(userMatch[1]);
    }

    // Рейтинг
    const ratingMatch = html.match(/rating\s+(\d+\.?\d*)\s+out of 5/i);
    if (ratingMatch) {
        page.rating = parseFloat(ratingMatch[1]);
    }

    // Количество оценок
    const countMatch = html.match(/([\d.,]+\s*[KMB]?)\s*(?:ratings?|reviews?)\b/i);
    if (countMatch) {
        page.ratingCount = parseCount(countMatch[1]);
    }

    return page;
}

async function scrapeExtensionStats(extensionId) {
    const stats = {
        id: extensionId,
        name: extensionId,
        users: null,
        rating: 0,
        ratingCount: 0,
        storeUrl: `https://chromewebstore.google.com/detail/${extensionId}`
    };

    let lastError = null;

    for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
        try {
            const page = await fetchExtensionPage(extensionId);

            // Дополняем данные из предыдущих попыток (версии страницы разные)
            if (page.name !== extensionId) stats.name = page.name;
            if (page.users !== null) stats.users = page.users;
            if (page.rating > 0) stats.rating = page.rating;
            if (page.ratingCount > 0) stats.ratingCount = page.ratingCount;

            if (stats.users !== null) return stats;
        } catch (error) {
            lastError = error.message;
            console.error(`Attempt ${attempt} failed: ${extensionId}`, error.message);
        }

        if (attempt < MAX_FETCH_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }

    if (stats.users === null) {
        stats.error = lastError || 'users count not found in page HTML';
        console.error(`No users count: ${extensionId} (${stats.error})`);
    }

    return stats;
}

function formatChromeStatsMessage(stats) {
    // Минское время (UTC+3)
    const now = new Date();
    const minskTime = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    
    const d = String(minskTime.getUTCDate()).padStart(2, '0');
    const m = String(minskTime.getUTCMonth() + 1).padStart(2, '0');
    const y = minskTime.getUTCFullYear();
    const h = String(minskTime.getUTCHours()).padStart(2, '0');
    const min = String(minskTime.getUTCMinutes()).padStart(2, '0');
    
    let message = '<b>🔌 Chrome Web Store Statistics</b>\n';
    message += '━━━━━━━━━━━━━━━━━\n\n';

    if (stats.length > 0) {
        const known = stats.filter(s => typeof s.users === 'number');
        const unknown = stats.length - known.length;
        const totalUsers = known.reduce((sum, s) => sum + s.users, 0);

        message += `<b>📊 Summary</b>\n`;
        message += `├ Extensions: ${stats.length}\n`;
        message += `└ Total users: ${formatNumber(totalUsers)}`;
        if (unknown > 0) message += ` <i>(no data for ${unknown})</i>`;
        message += `\n\n`;
        
        message += `<b>📈 Extensions</b>\n`;
        
        stats.forEach((stat, index) => {
            const ratingStars = stat.rating > 0 ? 
                '★'.repeat(Math.round(stat.rating)) + '☆'.repeat(5 - Math.round(stat.rating)) : 
                '';
            
            const usersText = typeof stat.users === 'number'
                ? `<b>${formatNumber(stat.users)}</b>`
                : '<i>n/a</i>';

            message += `\n${index + 1}. <a href="${stat.storeUrl}">${stat.name}</a>\n`;
            message += `├ 👥 Users: ${usersText}\n`;

            if (stat.rating > 0) {
                message += `├ ⭐ ${ratingStars}`;
                if (stat.ratingCount > 0) {
                    message += ` (${formatNumber(stat.ratingCount)})`;
                }
                message += `\n`;
            }
        });
        
    } else {
        message += '❌ No data available\n';
    }

    message += '\n━━━━━━━━━━━━━━━━━';
    message += `\n⏰ Updated: ${d}.${m}.${y}, ${h}:${min} MSK`;

    return message;
}

function formatNumber(num) {
    if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return num.toString();
}

async function sendTelegramMessage(botToken, chatId, text) {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_id: chatId,
            text: text,
            parse_mode: 'HTML',
            disable_web_page_preview: true
        })
    });

    if (!response.ok) {
        const error = await response.text();
        console.error('Telegram error:', error);
        
        const plainText = text.replace(/<[^>]*>/g, '');
        const fallbackResponse = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: plainText,
                disable_web_page_preview: true
            })
        });
        return await fallbackResponse.json();
    }

    return await response.json();
}

exports.main = main;