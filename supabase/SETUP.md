# VibeGram — что нужно сделать вручную

Я подготовил код и SQL, но часть шагов требует доступа к Supabase Dashboard / деплою.

## 1. Запустить SQL-схему

1. Откройте **Supabase → SQL Editor**.
2. Скопируйте и выполните файл `supabase/schema.sql` целиком.
3. Проверьте, что создались таблицы: `profiles`, `chats`, `chat_members`, `messages`, `donations`, `push_subscriptions`, `call_signals`.

## 2. Проверить Auth

- **Authentication → Providers → Email**: Email включён, Confirm email включён.
- **Authentication → Email Templates → Confirm signup**: в шаблоне есть `{{ .Token }}`.
- **Authentication → URL Configuration**: Site URL = `https://vibegramik.vercel.app`, Redirect URLs включают `https://vibegramik.vercel.app/**` и `http://localhost:8000/**`.

## 3. Realtime

SQL уже добавляет таблицы в `supabase_realtime`. Если сообщения не приходят в реальном времени, проверьте в **Database → Publications → supabase_realtime**, что таблицы `messages`, `chats`, `chat_members`, `call_signals` включены.

## 4. Storage

SQL создаёт buckets `avatars`, `media`, `voice`, `circles`. Проверьте их в **Storage**. Для продакшена лучше ужесточить storage policies (сейчас упрощённые).

## 5. Web Push (нужен деплой Edge Function)

Клиент уже подписывается на push. Чтобы пуши реально отправлялись:

1. Установите Supabase CLI и залогиньтесь.
2. Задайте секреты функции:

```bash
supabase secrets set VAPID_PUBLIC_KEY="BBNEnG022-TdiZuWDXq3kw2RExJXjAtnzLPVoIHXmzSPGfxcEEFJlA_NKSZgrqwiA5Eb40LhEUBRyFxzlGNfQC0"
supabase secrets set VAPID_PRIVATE_KEY="<из supabase/vapid.json>"
supabase secrets set VAPID_SUBJECT="mailto:ваш-email@example.com"
```

3. Задеплойте функцию:

```bash
supabase functions deploy push-on-message
```

4. В Supabase Dashboard создайте **Database Webhook**:
   - Table: `messages`
   - Events: `Insert`
   - Type: `Supabase Edge Function`
   - Function: `push-on-message`

> Файл `supabase/vapid.json` содержит приватный ключ VAPID. Не публикуйте его в публичный репозиторий.

## 6. Звонки WebRTC

Базовые звонки работают через STUN + Supabase signaling (`call_signals` table). Для стабильной работы через NAT/мобильные сети добавьте TURN-сервер в `app.js` в `RTC_CONFIG`:

```js
{ urls: 'turn:YOUR_TURN_SERVER:3478', username: '...', credential: '...' }
```

Бесплатные/простые варианты: Cloudflare Calls TURN, Metered TURN, собственный coturn.

## 7. Деплой

Проект статический (`index.html`, `styles.css`, `app.js`, `sw.js`). Если Vercel подключён к GitHub — просто запушьте изменения в репозиторий. Если нет — загрузите папку проекта в Vercel/GitHub вручную.