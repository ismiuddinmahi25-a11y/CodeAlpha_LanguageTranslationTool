# LingoBridge – Language Translation Tool

LingoBridge is a web-based language translation tool designed to make multilingual communication easier. It provides a clean, responsive, and user-friendly interface where users can enter text, select languages, and translate content between different languages.

## Features

- **Multiple Language Support:** Supports 16 languages, including English, Bengali, Spanish, French, German, Italian, Portuguese, Dutch, Russian, Arabic, Hindi, Chinese (Simplified), Japanese, Korean, Turkish, and Urdu.
- **Automatic Language Detection:** Uses client-side language detection based on character scripts and text patterns to identify the likely source language.
- **Language Selection:** Allows users to choose their preferred source and target languages.
- **Language Swap:** Quickly switches the selected source and target languages.
- **Character Counter:** Displays the number of characters entered, with a maximum limit of 5,000 characters.
- **Copy Translation:** Allows users to copy translated text easily.
- **Clear Text:** Provides an option to clear the input text.
- **Responsive Design:** Designed to work across desktop, tablet, and mobile devices.
- **Text Processing:** Divides longer text into smaller chunks before sending translation requests.

## Technologies Used

- HTML5
- CSS3
- JavaScript
- MyMemory Translation API
- Lucide Icons
- Google Fonts

## API Used

LingoBridge uses the **MyMemory Translated API** to provide translation functionality.

**API Endpoint:**

`https://api.mymemory.translated.net/get`

Translation requests are sent to the API using the selected source and target language codes. Longer text is divided into smaller chunks to accommodate request size limitations.

**Note:** Translation results and availability depend on the external API service. Usage limits, network connectivity, and service availability may affect translation requests.

## Project Structure

```text
CodeAlpha_LanguageTranslationTool/
│
├── index.html
├── README.md
├── .gitignore
│
└── assets/
    ├── css/
    │   └── style.css
    │
    └── js/
        └── script.js
```

## Installation and Setup

Follow these steps to run the project locally:

1. Open the project folder in Visual Studio Code.
2. Install the **Live Server** extension if it is not already installed.
3. Right-click on `index.html`.
4. Select **Open with Live Server**.
5. The LingoBridge application will open in your default web browser.

## How to Use

1. Open the LingoBridge application in your browser.
2. Enter the text you want to translate.
3. Select the source language or choose **Auto Detect**.
4. Select the target language.
5. Click the **Translate** button.
6. Wait for the translation to complete.
7. View the translated result.
8. Click the **Copy** button to copy the translated text.

## Project Purpose

The purpose of LingoBridge is to provide a simple and accessible interface for translating text between different languages. This project demonstrates practical frontend development skills, JavaScript programming, API integration, responsive web design, and client-side text processing.

## Author

**Ismi Uddin Mahi**

Computer Science and Engineering Student

## Acknowledgement

This project was developed as part of the **CodeAlpha Internship Program**.