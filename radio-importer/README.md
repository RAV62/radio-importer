# Импорт радио (radio-importer)

Плагин Volumio 4 (Bookworm): добавление радиостанций в МОИ РАДИО списком
через страницу настроек, без командной строки.

Установка:
  cd ~/radio-importer
  volumio plugin install
  sudo systemctl restart volumio

Использование: Настройки -> Плагины -> Импорт радио -> включить -> настройки.
Форматы: JSON-массив (рекомендуется), m3u (#EXTINF + ссылка), строки вида "Название,ссылка".
Режимы: замена списка или добавление (дубликаты по ссылке пропускаются).
Бэкап перед записью: /data/favourites/my-web-radio.bak
Восстановление: cp /data/favourites/my-web-radio.bak /data/favourites/my-web-radio
