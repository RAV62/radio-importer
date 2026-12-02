'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const url = require('url');
const libQ = require('/volumio/node_modules/kew');

const FAVOURITES_FILE = '/data/favourites/my-web-radio';
// Расширенные данные (логотипы, категории) храним рядом с плагином:
// в нативный файл «МОИ РАДИО» пишем только базовые поля
const DATA_FILE = path.join(__dirname, 'stations-data.json');
const EXPORT_FILE = path.join(__dirname, 'export-my-radio.json');
const ARCHIVE_FILE = path.join(__dirname, 'radio-images-backup.zip');

// Твой труд — источник логотипов: ключ = cat_ + md5(uri), картинка в images/
const LIB_DIR = '/data/plugins/music_service/radio-library';
const LIB_LOGO_BASE = '/albumart?sourceicon=music_service/radio-library/images/';

// Постоянные ссылки на выгрузки (показываем в полях на странице плагина)
const EXPORT_URL = 'http://volumio.local/albumart?sourceicon=miscelllameous/radio-importer/export-my-radio.json';
const ARCHIVE_URL = 'http://volumio.local/albumart?sourceicon=miscelllameous/radio-importer/radio-images-backup.zip';

// Места поиска архива, если пользователь не указал путь: домашняя папка и сам плагин.
// Флешки в /mnt функция restoreLabor обыщет отдельно — путь к ним заранее не известен
const RESTORE_ZIP_CANDIDATES = ['/home/volumio/radio-images-backup.zip', ARCHIVE_FILE];

module.exports = RadioImporter;

function RadioImporter(context) {
	this.context = context;
	this.commandRouter = context.coreCommand;
	this.logger = context.logger;
	this.config = {};
}

RadioImporter.prototype.onVolumioStart = function () {
	const self = this;
	try {
		const configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
		self.config = JSON.parse(fs.readFileSync(configFile, 'utf8') || '{}');
	} catch (e) {
		self.config = {};
	}
	return libQ.resolve();
};

RadioImporter.prototype.onStart = function () { return libQ.resolve(); };
RadioImporter.prototype.onStop = function () { return libQ.resolve(); };

RadioImporter.prototype.getConfigurationFiles = function () {
	return ['config.json'];
};

RadioImporter.prototype.getUIConfig = function () {
	const uiconf = JSON.parse(fs.readFileSync(path.join(__dirname, 'UIConfig.json'), 'utf8'));
	uiconf.sections[0].content[0].value = '';
	uiconf.sections[0].content[1].value = this.config.merge_mode === true;
	uiconf.sections[2].content[0].value = this.config.export_url || EXPORT_URL;
	uiconf.sections[2].content[1].value = this.config.archive_url || ARCHIVE_URL;
	return libQ.resolve(uiconf);
};

// === Импорт ===

RadioImporter.prototype.savePlaylist = function (data) {
	const self = this;
	try {
		const content = String((data && data.playlist_content) || '').trim();
		const merge = !!(data && data.merge_mode);

		if (!content) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Поле пустое — вставьте список');
			return;
		}

		const parsed = parseInput(content);
		if (!parsed || !parsed.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Не удалось распознать ни одной станции');
			return;
		}

		// Дубликаты по точному URL внутри загружаемого списка: оставляем последнюю запись
		const seenUri = {};
		const unique = [];
		let dupCount = 0;
		for (let i = parsed.length - 1; i >= 0; i--) {
			const u = String(parsed[i].uri).trim();
			if (seenUri[u]) { dupCount++; continue; }
			seenUri[u] = true;
			unique.unshift(parsed[i]);
		}

		self.commandRouter.pushToastMessage('info', 'Импорт радио',
			'Проверяю доступность ' + unique.length + ' станций' + (dupCount ? ' (дубликатов в списке: ' + dupCount + ')' : ''));

		let lastProgress = 0;

		checkAll(unique, 4,
			function (n, total, name, ok) {
				self.logger.info('[radio-importer] проверка ' + n + '/' + total + ' → ' + (ok ? 'OK' : 'FAIL') + ' ' + name);
				const now = Date.now();
				if (now - lastProgress < 1000) return;
				lastProgress = now;
				const pct = Math.round(n / total * 100);
				const filled = Math.round(pct / 10);
				const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);
				self.commandRouter.pushToastMessage(
					'info',
					'Проверка станций ' + pct + '%',
					n + ' из ' + total + '  ' + bar,
					null,
					1000
				);
			},
			function (alive, deadNames) {
				if (!alive.length) {
					self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ни одна станция не отвечает — импорт отменён');
					return;
				}

				let current = [];
				try {
					const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
					if (Array.isArray(arr)) current = arr;
				} catch (e) {}

				// Обогащаем логотипами из radio-library (cat_ + md5(uri)),
				// расширенные данные — в stations-data.json
				enrichFromLibrary(alive);
				saveExtended(alive);
				const aliveNative = alive.map(toNative);

				let result;
				if (merge) {
					result = current.slice();
					const seen = new Set(current.map(function (e) { return String(e.uri).trim(); }));
					for (const s of aliveNative) {
						if (!seen.has(String(s.uri).trim())) { result.push(s); seen.add(String(s.uri).trim()); }
					}
				} else {
					result = aliveNative.slice();
				}

				fs.mkdirSync(path.dirname(FAVOURITES_FILE), { recursive: true });
				fs.writeFileSync(FAVOURITES_FILE + '.bak', JSON.stringify(current, null, 2) + '\n');
				const tmp = FAVOURITES_FILE + '.tmp';
				fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
				fs.renameSync(tmp, FAVOURITES_FILE);

				self.config.playlist_content = content;
				self.config.merge_mode = merge;
				try {
					fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(self.config, null, 2) + '\n');
				} catch (e) {}

				let summary;
				if (dupCount) summary = 'Дубликатов в списке пропущено: ' + dupCount + '. ';
				else summary = '';
				if (merge) {
					summary += 'Добавлено станций: ' + (result.length - current.length) + '. Всего в списке: ' + result.length + '. Недоступных пропущено: ' + deadNames.length;
				} else {
					summary += 'Загружено станций: ' + result.length + '. Недоступных пропущено: ' + deadNames.length;
				}
				summary += deadList(deadNames);
				self.commandRouter.pushToastMessage('success', 'Импорт завершён', summary, null, 86400000);
			});
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// === Проверка уже загруженного списка ===

RadioImporter.prototype.checkExisting = function () {
	const self = this;
	try {
		let current = [];
		try {
			const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
			if (Array.isArray(arr)) current = arr;
		} catch (e) {}

		if (!current.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Список «МОИ РАДИО» пуст — проверять нечего');
			return;
		}

		self.commandRouter.pushToastMessage('info', 'Импорт радио', 'Проверяю ' + current.length + ' загруженных станций');

		let lastProgress = 0;

		checkAll(current, 4,
			function (n, total, name, ok) {
				self.logger.info('[radio-importer] проверка ' + n + '/' + total + ' → ' + (ok ? 'OK' : 'FAIL') + ' ' + name);
				const now = Date.now();
				if (now - lastProgress < 1000) return;
				lastProgress = now;
				const pct = Math.round(n / total * 100);
				const filled = Math.round(pct / 10);
				const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);
				self.commandRouter.pushToastMessage(
					'info',
					'Проверка станций ' + pct + '%',
					n + ' из ' + total + '  ' + bar,
					null,
					1000
				);
			},
			function (alive, deadNames) {
				if (!alive.length) {
					self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ни одна станция не отвечает — файл не менял, проверьте интернет');
					return;
				}

				fs.writeFileSync(FAVOURITES_FILE + '.bak', JSON.stringify(current, null, 2) + '\n');
				const tmp = FAVOURITES_FILE + '.tmp';
				fs.writeFileSync(tmp, JSON.stringify(alive, null, 2) + '\n');
				fs.renameSync(tmp, FAVOURITES_FILE);

				let summary = 'Проверено станций: ' + alive.length + '. Удалено недоступных: ' + deadNames.length;
				summary += deadList(deadNames);
				self.commandRouter.pushToastMessage('success', 'Проверка загруженных завершена', summary, null, 86400000);
			});
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// === Удаление дубликатов ===
// Строгое сравнение по точному uri (после trim): для каждого URL остаётся
// последняя запись. Ничего по подстрокам не ищем — в тройняшки-FLAC не путаемся.

RadioImporter.prototype.removeDuplicates = function () {
	const self = this;
	try {
		let current = [];
		try {
			const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
			if (Array.isArray(arr)) current = arr;
		} catch (e) {}

		if (!current.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Список «МОИ РАДИО» пуст — чистить нечего');
			return;
		}

		const last = {};
		current.forEach(function (s, i) { last[String(s.uri).trim()] = i; });
		const out = current.filter(function (s, i) { return last[String(s.uri).trim()] === i; });
		const removed = current.length - out.length;

		fs.writeFileSync(FAVOURITES_FILE + '.dedup.bak', JSON.stringify(current, null, 2) + '\n');
		const tmp = FAVOURITES_FILE + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
		fs.renameSync(tmp, FAVOURITES_FILE);

		if (removed) {
			self.commandRouter.pushToastMessage('success', 'Удаление дубликатов',
				'Было: ' + current.length + '. Удалено дублей: ' + removed + '. Осталось: ' + out.length, null, 86400000);
		} else {
			self.commandRouter.pushToastMessage('success', 'Удаление дубликатов',
				'Дубликатов не найдено — все ' + out.length + ' станций уникальны', null, 86400000);
		}
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// === Экспорт списка и архива логотипов ===
// Список пишется в формате, который сам импортер принимает на вход:
// {format, version, categories, stations} — туда-обратно без потерь.
// Заодно собирается ZIP: папка images труда плюс stations.json и spb.json.

RadioImporter.prototype.exportList = function () {
	const self = this;
	try {
		let current = [];
		try {
			const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
			if (Array.isArray(arr)) current = arr;
		} catch (e) {}

		if (!current.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Список «МОИ РАДИО» пуст — экспортировать нечего');
			return;
		}

		// Расширенные данные: категории и логотипы по uri
		let extended = { stations: [], categories: [] };
		try {
			const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
			if (d && Array.isArray(d.stations)) extended = d;
		} catch (e) {}

		const byUri = {};
		for (const s of (extended.stations || [])) byUri[s.uri] = s;
		const catByLabel = {};
		for (const c of (extended.categories || [])) {
			if (c && c.label) catByLabel[c.label] = c;
		}

		const usedCats = [];
		const usedCatsSet = {};
		const stations = current.map(function (s) {
			const uri = String(s.uri).trim();
			const ext = byUri[uri] || {};
			const rec = {
				name: s.name || s.title || uri,
				uri: uri,
				category: ext.category || ''
			};
			if (ext.logo) rec.logo = ext.logo;
			if (rec.category && !usedCatsSet[rec.category]) {
				usedCatsSet[rec.category] = true;
				const c = { id: rec.category, label: rec.category };
				if (catByLabel[rec.category] && catByLabel[rec.category].image) c.image = catByLabel[rec.category].image;
				usedCats.push(c);
			}
			return rec;
		});

		const payload = {
			format: 'radio-importer-data',
			version: 1,
			categories: usedCats,
			stations: stations
		};
		fs.writeFileSync(EXPORT_FILE, JSON.stringify(payload, null, 2) + '\n');

		self.config.export_url = EXPORT_URL;
		self.config.archive_url = ARCHIVE_URL;
		try {
			fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(self.config, null, 2) + '\n');
		} catch (e) {}

		// Архив логотипов: важная часть, но не повод ронять экспорт списка
		let archiveNote = '';
		try {
			const arch = createImagesArchive();
			if (arch) {
				archiveNote = '. Архив логотипов: ' + arch.count + ' файлов, ' + Math.round(arch.size / 1024) + ' КБ';
			} else {
				archiveNote = '. Архив логотипов не создан: папка images не найдена';
			}
		} catch (e) {
			self.logger.error('[radio-importer] ошибка создания архива: ' + e.message);
			archiveNote = '. Архив логотипов не создан (подробности в журнале)';
		}

		self.commandRouter.pushToastMessage('success', 'Экспорт готов',
			'Станций: ' + stations.length + ', категорий: ' + usedCats.length + archiveNote +
			'. Ссылки — в полях секции «Экспорт» (обновите страницу, если поля пустые)',
			null, 86400000);
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// === Восстановление труда из архива ===
// Ищем архив в домашних местах, в папке плагина и на всех USB-носителях.
// Вглубь на два уровня: и /mnt/SANDISK/radio-images-backup.zip,
// и /mnt/USB/usb0/radio-images-backup.zip — как смонтируется, от нас не зависит.
// Ожидается ZIP, созданный нашим же экспортом (метод store).
// Логотипы кладутся в images труда, stations.json и spb.json — в корень труда.
// Всё, что перезаписывается, предварительно уходит в .bak.

RadioImporter.prototype.restoreLabor = function () {
	const self = this;
	try {
		const candidates = RESTORE_ZIP_CANDIDATES.slice();
		try {
			const mounts = fs.readdirSync('/mnt');
			for (const m of mounts) {
				const base = path.join('/mnt', m);
				candidates.push(path.join(base, 'radio-images-backup.zip'));
				try {
					const inner = fs.readdirSync(base);
					for (const d of inner) {
						if (d === 'radio-images-backup.zip') continue;
						try {
							if (!fs.statSync(path.join(base, d)).isDirectory()) continue;
							candidates.push(path.join(base, d, 'radio-images-backup.zip'));
						} catch (e) {}
					}
				} catch (e) {}
			}
		} catch (e) {}

		let zipPath = null;
		for (const c of candidates) {
			try {
				if (fs.existsSync(c) && fs.statSync(c).size > 22) { zipPath = c; break; }
			} catch (e) {}
		}

		if (!zipPath) {
			self.commandRouter.pushToastMessage('error', 'Восстановление',
				'Архив не найден. Положите radio-images-backup.zip в корень флешки и вставьте её в плеер',
				null, 86400000);
			return;
		}
		self.doRestore(zipPath);
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Восстановление', 'Ошибка: ' + e.message);
	}
};

// Общая распаковка: путь к ZIP → логотипы в images, данные в корень труда
RadioImporter.prototype.doRestore = function (zipPath) {
	const self = this;
	try {
		const buf = fs.readFileSync(zipPath);
		const entries = readZipEntries(buf);
		if (!entries || !entries.length) {
			self.commandRouter.pushToastMessage('error', 'Восстановление',
				'Файл ' + zipPath + ' не читается как ZIP (возможно, повреждён или сжат внешним архиватором)', null, 86400000);
			return;
		}

		const imagesDir = path.join(LIB_DIR, 'images');
		fs.mkdirSync(imagesDir, { recursive: true });

		let imgs = 0, jsons = 0, skipped = 0;

		for (const e of entries) {
			// Безопасность: принимаем только имена из белого списка, никаких путей наружу
			if (e.method !== 0) { skipped++; continue; }
			if (/^images\/[^/\\]+$/.test(e.name)) {
				const fileName = e.name.slice('images/'.length);
				fs.writeFileSync(path.join(imagesDir, fileName), e.data);
				imgs++;
			} else if (e.name === 'stations.json' || e.name === 'spb.json') {
				const dest = path.join(LIB_DIR, e.name);
				try {
					if (fs.existsSync(dest)) fs.writeFileSync(dest + '.bak', fs.readFileSync(dest));
				} catch (e2) {}
				fs.writeFileSync(dest, e.data);
				jsons++;
			} else {
				skipped++;
			}
		}

		if (!imgs && !jsons) {
			self.commandRouter.pushToastMessage('error', 'Восстановление',
				'В архиве не нашлось ни логотипов, ни файлов данных — это не тот ZIP', null, 86400000);
			return;
		}

		self.commandRouter.pushToastMessage('success', 'Восстановление завершено',
			'Источник: ' + zipPath + '. Логотипов записано: ' + imgs + ', файлов данных: ' + jsons +
			(skipped ? ', пропущено посторонних записей: ' + skipped : '') +
			'. Существовавшие файлы данных сохранены с суффиксом .bak',
			null, 86400000);
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Восстановление', 'Ошибка: ' + e.message);
	}
};

// === Сборка ZIP без внешних библиотек ===
// Внутрь кладём всю папку images труда плюс stations.json и spb.json —
// это полный снимок труда: картинки без привязок, как мы выяснили, сами по себе мертвы.

function createImagesArchive() {
	const imagesDir = path.join(LIB_DIR, 'images');
	if (!fs.existsSync(imagesDir)) return null;

	const files = [];
	const names = fs.readdirSync(imagesDir);
	for (const n of names) {
		const full = path.join(imagesDir, n);
		try {
			if (!fs.statSync(full).isFile()) continue;
			files.push({ name: 'images/' + n, data: fs.readFileSync(full) });
		} catch (e) {}
	}

	// Файлы данных труда — если есть
	for (const j of ['stations.json', 'spb.json']) {
		const full = path.join(LIB_DIR, j);
		try {
			if (fs.existsSync(full)) files.push({ name: j, data: fs.readFileSync(full) });
		} catch (e) {}
	}

	if (!files.length) return null;
	fs.writeFileSync(ARCHIVE_FILE, makeZip(files));
	return { count: files.length, size: fs.statSync(ARCHIVE_FILE).size };
}

// Минимальный корректный ZIP (метод store, без сжатия): локальные заголовки,
// центральный каталог и EOCD. PNG и так сжаты, повторное сжатие ничего не даст.
let crcTable = null;

function crc32(buf) {
	if (!crcTable) {
		crcTable = new Int32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
			crcTable[n] = c;
		}
	}
	let crc = -1;
	for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xFF];
	return (crc ^ -1) >>> 0;
}

function makeZip(files) {
	const chunks = [];
	const central = [];
	let offset = 0;

	for (const f of files) {
		const nameBuf = Buffer.from(f.name, 'utf8');
		const crc = crc32(f.data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);   // версия
		local.writeUInt16LE(0, 6);    // флаги
		local.writeUInt16LE(0, 8);    // метод: store
		local.writeUInt16LE(0, 10);   // время
		local.writeUInt16LE(0, 12);   // дата
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(f.data.length, 18);
		local.writeUInt32LE(f.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		chunks.push(local, nameBuf, f.data);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0, 8);
		cd.writeUInt16LE(0, 10);
		cd.writeUInt16LE(0, 12);
		cd.writeUInt16LE(0, 14);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(f.data.length, 20);
		cd.writeUInt32LE(f.data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt16LE(0, 30);
		cd.writeUInt16LE(0, 32);
		cd.writeUInt16LE(0, 34);
		cd.writeUInt16LE(0, 36);
		cd.writeUInt32LE(0, 38);
		cd.writeUInt32LE(offset, 42);
		central.push(Buffer.concat([cd, nameBuf]));

		offset += 30 + nameBuf.length + f.data.length;
	}

	const cdBuf = Buffer.concat(central);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(files.length, 8);
	eocd.writeUInt16LE(files.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat(chunks.concat([cdBuf, eocd]));
}

// Читатель нашего ZIP: находит EOCD с конца файла, идёт по центральному
// каталогу и вынимает данные каждой записи (метод store — без распаковки).
function readZipEntries(buf) {
	let eocd = -1;
	const from = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= from; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
	}
	if (eocd === -1) return null;

	const count = buf.readUInt16LE(eocd + 10);
	if (count < 1) return null;

	let p = buf.readUInt32LE(eocd + 16);
	const entries = [];
	for (let i = 0; i < count; i++) {
		if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
		const method = buf.readUInt16LE(p + 10);
		const compSize = buf.readUInt32LE(p + 20);
		const nameLen = buf.readUInt16LE(p + 28);
		const extraLen = buf.readUInt16LE(p + 30);
		const commentLen = buf.readUInt16LE(p + 32);
		const localOff = buf.readUInt32LE(p + 42);
		const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');

		let data = Buffer.alloc(0);
		if (method === 0 && localOff + 30 <= buf.length) {
			const lNameLen = buf.readUInt16LE(localOff + 26);
			const lExtraLen = buf.readUInt16LE(localOff + 28);
			const dataStart = localOff + 30 + lNameLen + lExtraLen;
			if (dataStart + compSize <= buf.length) {
				data = buf.slice(dataStart, dataStart + compSize);
			}
		}
		entries.push({ name: name, method: method, data: data });
		p += 46 + nameLen + extraLen + commentLen;
	}
	return entries;
}

// === Вспомогательные функции ===

// Список выпавших станций для итоговой плашки: первые пять имён, остальное — в журнале
function deadList(deadNames) {
	if (!deadNames.length) return '';
	return ' Выпали: ' + deadNames.slice(0, 5).join('; ') + (deadNames.length > 5 ? ' и ещё ' + (deadNames.length - 5) + ' (полный список в журнале)' : '');
}

function checkAll(items, limit, onProgress, done) {
	const alive = [];
	const deadNames = [];
	let index = 0;
	let finished = 0;

	function next() {
		if (index >= items.length) return;
		const item = items[index++];
		checkStream(item.uri, function (ok) {
			finished++;
			const name = item.name || item.uri;
			if (ok) alive.push(item); else deadNames.push(name);
			if (onProgress) onProgress(finished, items.length, name, ok);
			next();
			if (finished === items.length) done(alive, deadNames);
		});
	}

	for (let i = 0; i < limit; i++) next();
}

// Проверка потока средствами Node: GET-запрос, до 8 секунд на ответ,
// переход по редиректам до трёх раз, один повтор при сбое
function checkStream(uri, cb) {
	let attempt = 0;
	function run() {
		follow(uri, 0, function (ok) {
			if (ok || attempt >= 1) return cb(ok);
			attempt++;
			setTimeout(run, 1500);
		});
	}
	run();
}

function follow(uri, depth, cb) {
	let settled = false;
	function finish(ok) {
		if (settled) return;
		settled = true;
		cb(ok);
	}
	try {
		const mod = /^https:/i.test(uri) ? https : http;
		const req = mod.get(uri, { timeout: 8000, headers: { 'User-Agent': 'VolumioRadio/1.0', 'Icy-MetaData': '1' } }, function (res) {
			const code = res.statusCode || 0;
			const loc = res.headers.location;
			if ((code === 301 || code === 302 || code === 307 || code === 308) && loc && depth < 3) {
				res.resume();
				return follow(url.resolve(uri, loc), depth + 1, cb);
			}
			res.destroy();
			finish(code === 200 || code === 302);
		});
		req.on('timeout', function () { req.destroy(); finish(false); });
		req.on('error', function () { finish(false); });
	} catch (e) {
		finish(false);
	}
}

// Приводим запись к нативному виду «МОИ РАДИО»: только service, name, title, uri
function toNative(s) {
	return {
		service: s.service || 'webradio',
		name: s.name || s.title || s.uri,
		title: s.title || s.name || s.uri,
		uri: s.uri
	};
}

// Обогащение из труда: для каждого uri вычисляем cat_ + md5(uri),
// если в stations.json из radio-library есть логотип — проставляем путь к картинке
function enrichFromLibrary(items) {
	try {
		const lib = JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'stations.json'), 'utf8'));
		const logos = lib.logos || {};
		for (const s of items) {
			if (!s.uri) continue;
			const key = 'cat_' + crypto.createHash('md5').update(s.uri).digest('hex');
			const file = logos[key];
			if (!file) continue;
			const full = path.join(LIB_DIR, 'images', file);
			if (fs.existsSync(full)) {
				s.logo = LIB_LOGO_BASE + file;
			}
		}
	} catch (e) {}
}

// Сохраняем расширенные данные (лого, категории) в stations-data.json,
// обновляя существующие записи по uri
function saveExtended(items) {
	try {
		let dataFile = { format: 'radio-importer-data', version: 1, categories: [], stations: [] };
		try {
			const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
			if (d && Array.isArray(d.stations)) {
				dataFile = d;
				if (!Array.isArray(dataFile.categories)) dataFile.categories = [];
			}
		} catch (e) {}

		const byUri = {};
		for (const s of dataFile.stations) byUri[s.uri] = s;
		const cats = {};
		for (const c of dataFile.categories) cats[c.label || c] = c;

		for (const s of items) {
			if (!s.uri) continue;
			const rec = byUri[s.uri] || (byUri[s.uri] = { uri: s.uri, name: s.name });
			if (s.name) rec.name = s.name;
			if (s.logo) rec.logo = s.logo;
			if (s.category) {
				rec.category = s.category;
				if (!cats[s.category]) {
					const c = { label: s.category };
					if (s.catlogo) c.image = s.catlogo;
					dataFile.categories.push(c);
					cats[s.category] = c;
				} else if (s.catlogo && !cats[s.category].image) {
					cats[s.category].image = s.catlogo;
				}
			}
		}
		dataFile.stations = Object.keys(byUri).map(function (k) { return byUri[k]; });
		fs.writeFileSync(DATA_FILE, JSON.stringify(dataFile, null, 2) + '\n');
	} catch (e) {}
}

function parseInput(text) {
	text = text.trim();
	if (!text) return null;

	// JSON: старый формат (массив записей) или полный (объект со stations и categories)
	if (text[0] === '[' || text[0] === '{') {
		let data = null;
		try {
			data = JSON.parse(text);
		} catch (e) {
			data = null;
		}
		if (data) {
			let stations = null;
			const catMap = {};
			if (Array.isArray(data)) {
				stations = data;
			} else if (Array.isArray(data.stations)) {
				stations = data.stations;
				const cats = Array.isArray(data.categories) ? data.categories : [];
				for (const c of cats) {
					if (!c) continue;
					if (typeof c === 'string') { catMap[c] = c; continue; }
					const key = String(c.id || c.label || '');
					if (key) catMap[key] = String(c.label || c.id);
				}
			}
			if (stations) {
				const out = [];
				for (const e of stations) {
					if (!e || typeof e.uri !== 'string' || !/^https?:\/\//i.test(e.uri)) continue;
					const name = String(e.name || e.title || e.uri);
					const rec = { service: e.service || 'webradio', name: name, title: String(e.title || name), uri: e.uri };
					if (e.logo) rec.logo = String(e.logo);
					const catKey = String(e.category || '');
					const catLabel = catMap[catKey] || (typeof e.category === 'string' ? e.category : '') || String(e.categoryLabel || '');
					if (catLabel) rec.category = catLabel;
					if (e.catlogo) rec.catlogo = String(e.catlogo);
					out.push(rec);
				}
				return out.length ? out : null;
			}
			// разобрались, но списка станций внутри нет
			return null;
		}
	}

	// M3U / M3U8: строки #EXTINF (с атрибутами или без) + строка URL под ней
	if (/#EXTINF/i.test(text)) {
		const stations = [];
		let pending = null;
		const lines = text.split(/\r?\n/);
		for (const raw of lines) {
			const line = raw.trim();
			if (!line) continue;
			if (/^#EXTINF/i.test(line)) {
				pending = parseExtinf(line);
				// URL ищем только вне кавычек атрибутов, иначе логотип примем за поток
				const lineNoAttrs = line.replace(/([A-Za-z0-9_-]+)="([^"]*)"/g, ' ');
				const inlineUrl = lineNoAttrs.match(/(https?:\/\/\S+)/i);
				if (inlineUrl) {
					const uri = inlineUrl[1];
					const attrs = pending.attrs;
					const name = pending.name || uri;
					const rec = { service: 'webradio', name: name, title: name, uri: uri };
					if (attrs['tvg-logo']) rec.logo = attrs['tvg-logo'];
					if (attrs['group-title']) rec.category = attrs['group-title'];
					const catlogo = attrs['tvg-catlogo'] || attrs['catlogo'];
					if (catlogo) rec.catlogo = catlogo;
					stations.push(rec);
					pending = null;
				}
			} else if (line[0] === '#') {
				continue; // прочие директивы (#EXTM3U, #EXTVLCOPT и т. п.)
			} else {
				const mu = line.match(/^(https?:\/\/\S+)/i);
				if (!mu) { pending = null; continue; }
				const uri = mu[1];
				const attrs = pending ? pending.attrs : {};
				const name = (pending && pending.name) || uri;
				const rec = { service: 'webradio', name: name, title: name, uri: uri };
				if (attrs['tvg-logo']) rec.logo = attrs['tvg-logo'];
				if (attrs['group-title']) rec.category = attrs['group-title'];
				const catlogo = attrs['tvg-catlogo'] || attrs['catlogo'];
				if (catlogo) rec.catlogo = catlogo;
				stations.push(rec);
				pending = null;
			}
		}
		if (stations.length) return stations;
	}

	// Одиночный URL
	if (/^https?:\/\//i.test(text) && !/\s/.test(text)) {
		return [{ service: 'webradio', name: text, title: text, uri: text }];
	}

	// Свободный текст: вытаскиваем URL и имена перед ними
	const stations2 = [];

	const chunks = text.split(/(?=https?:\/\/)/i);
	for (const chunk of chunks) {
		const mu = chunk.match(/https?:\/\/\S+/i);
		if (!mu) continue;
		const uri = mu[0];
		const pre = chunk.slice(0, mu.index).trim();
		let name = '';
		const extinf = pre.match(/#EXTINF[^,]*,(.*)$/);
		if (extinf) {
			name = extinf[1].trim();
		} else if (pre) {
			name = pre.replace(/,\s*$/, '').trim();
		}
		stations2.push({ service: 'webradio', name: name || uri, title: name || uri, uri: uri });
	}
	return stations2.length ? stations2 : null;
}

// Разбор строки #EXTINF: атрибуты — до первой запятой, название — после неё
function parseExtinf(line) {
	const ci = line.indexOf(',');
	const head = ci === -1 ? line : line.slice(0, ci);
	const name = ci === -1 ? '' : line.slice(ci + 1).trim();
	const attrs = {};
	const attrRe = /([A-Za-z0-9_-]+)="([^"]*)"/g;
	let m;
	while ((m = attrRe.exec(head)) !== null) attrs[m[1].toLowerCase()] = m[2];
	return { attrs: attrs, name: name };
}
