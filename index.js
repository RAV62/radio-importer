'use strict';

const fs = require('fs');
const path = require('path');
const libQ = require('/volumio/node_modules/kew');

const FAVOURITES_FILE = '/data/favourites/my-web-radio';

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
	uiconf.sections[0].content[0].value = this.config.playlist_content || '';
	uiconf.sections[0].content[1].value = this.config.merge_mode === true;
	return libQ.resolve(uiconf);
};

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

		let current = [];
		try {
			const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
			if (Array.isArray(arr)) current = arr;
		} catch (e) {}

		let result;
		if (merge) {
			result = current.slice();
			const seen = new Set(current.map(function (e) { return e.uri; }));
			for (const s of parsed) {
				if (!seen.has(s.uri)) { result.push(s); seen.add(s.uri); }
			}
		} else {
			result = parsed.slice();
		}

		if (!result.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Итоговый список пуст');
			return;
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

		if (merge) {
			self.commandRouter.pushToastMessage('success', 'Импорт радио', 'Добавлено: ' + (result.length - current.length) + ', всего: ' + result.length);
		} else {
			self.commandRouter.pushToastMessage('success', 'Импорт радио', 'Список заменён, всего станций: ' + result.length);
		}
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

function parseInput(text) {
	text = text.trim();
	if (!text) return null;

	if (text[0] === '[') {
		try {
			const arr = JSON.parse(text);
			if (Array.isArray(arr)) {
				const out = arr
					.filter(function (e) { return e && typeof e.uri === 'string' && /^https?:\/\//i.test(e.uri); })
					.map(function (e) {
						return { service: e.service || 'webradio', name: String(e.name || e.uri), title: String(e.name || e.uri), uri: e.uri };
					});
				return out.length ? out : null;
			}
		} catch (e) { return null; }
	}

	const stations = [];

	const m3uRe = /#EXTINF[^,]*,\s*([^#]*?)\s*(https?:\/\/[^\s#]+)/g;
	let m;
	while ((m = m3uRe.exec(text)) !== null) {
		const name = m[1].replace(/[\r\n]+/g, ' ').trim().replace(/,\s*$/, '');
		stations.push({ service: 'webradio', name: name || m[2], title: name || m[2], uri: m[2] });
	}
	if (stations.length) return stations;

	if (/^https?:\/\//i.test(text) && !/\s/.test(text)) {
		return [{ service: 'webradio', name: text, title: text, uri: text }];
	}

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
		stations.push({ service: 'webradio', name: name || uri, title: name || uri, uri: uri });
	}
	return stations.length ? stations : null;
}
