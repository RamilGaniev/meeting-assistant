# Ассистент встреч

Страница записывает звонок, превращает речь в текст и переводит с английского на русский.
Звук и текст остаются на компьютере. Сервера нет.

## Как пользоваться

1. Открой страницу в Chrome или Edge на компьютере.
2. Нажми «Подготовить заранее». Модели скачаются один раз.
3. Перед звонком нажми «Начать запись».
4. Выбери «Весь экран» и включи звук системы.
5. После звонка нажми «Завершить». Встреча сохранится в этом браузере.

Записывай встречу только с согласия участников.

## Что внутри

| Задача | Чем решается |
|---|---|
| Речь в текст | [whisper-large-v3-turbo](https://huggingface.co/onnx-community/whisper-large-v3-turbo) |
| Где в звуке речь | [Silero VAD](https://huggingface.co/onnx-community/silero-vad) |
| Кто говорит | [pyannote-segmentation-3.0](https://huggingface.co/onnx-community/pyannote-segmentation-3.0), [WeSpeaker ResNet34](https://huggingface.co/onnx-community/wespeaker-voxceleb-resnet34-LM) |
| Перевод во время звонка | встроенный переводчик Chrome, запасной вариант: [opus-mt-en-ru](https://huggingface.co/Xenova/opus-mt-en-ru) |
| Точный перевод | [Hy-MT3-1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B) |
| Запуск моделей в браузере | [Transformers.js](https://github.com/huggingface/transformers.js) |
| Чтение аудио и видео | [Mediabunny](https://mediabunny.dev) |

Шрифт Golos Text, лицензия SIL Open Font License 1.1.
