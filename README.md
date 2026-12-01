# VibeGram ✦

Минималистичный мессенджер: email-регистрация с кодом подтверждения, чаты, группы, каналы, профили, голосовые, видеокружки, звонки, токены ✦ и донаты.

## Стек

- Frontend: чистый HTML/CSS/JS
- Auth/DB/Realtime/Storage: Supabase
- Деплой: Vercel

## Что подключено

- **Supabase Auth** — регистрация/вход по email + пароль, подтверждение email кодом.
- **Supabase Database** — профили, чаты, участники, сообщения, донаты, push-подписки, call signaling.
- **Supabase Realtime** — новые сообщения и обновления чатов.
- **Supabase Storage** — аватарки, фото/видео, голосовые, кружки.
- **Web Push** — клиент и service worker готовы; для отправки нужен деплой Edge Function `supabase/functions/push-on-message`.
- **WebRTC звонки** — signaling через Supabase; для стабильности добавьте TURN в `app.js`.

## Быстрый старт

1. Создайте проект Supabase и выполните `supabase/schema.sql` в SQL Editor.
2. Проверьте Email Auth/шаблон с `{{ .Token }}` и URL Configuration.
3. Задеплойте папку проекта на Vercel.
4. Для push-уведомлений задеплойте Edge Function и создайте Database Webhook (см. `supabase/SETUP.md`).

## Структура

```
VibeGram/
├── index.html
├── styles.css
├── app.js
├── sw.js
├── logo-email.jpg
└── supabase/
    ├── schema.sql
    ├── SETUP.md
    ├── vapid.json              # приватный VAPID ключ — не публиковать
    └── functions/
        └── push-on-message/
            └── index.ts
```

## Важно

- Перед использованием выполните `supabase/schema.sql`.
- `supabase/vapid.json` содержит приватный ключ — не коммитьте в публичный репозиторий.
- Для стабильных звонков между сетями нужен TURN-сервер.