# HP SoftPaq BIOS image extractor

This standalone Windows utility extracts a `.bin` BIOS image from an HP
SoftPaq EXE that contains a flat-file Microsoft Cabinet. It does not launch the
updater or flash, modify, or validate a computer's firmware.

## Requirements and use

- Windows, with the built-in `expand.exe`
- Node.js 22 or newer

From this directory, run:

```powershell
node .\extract-bios.mjs C:\path\to\SoftPaq.exe
```

The image is written to the current directory. To choose another output path:

```powershell
node .\extract-bios.mjs C:\path\to\SoftPaq.exe C:\path\to\bios.bin
```

The utility refuses to overwrite an existing output file. If it finds no flat
`.bin` image, or more than one, it reports the issue instead of guessing.

## Verified sample and limits

The supplied `sp102452` sample is an HP Notebook System BIOS Update SoftPaq.
Its embedded text identifies the L71 ROM family; its cabinet contains
`L71_0149.bin`. The extracted image was 8,388,608 bytes with SHA-256
`f6e13694b84d8a22453472e2224766729d24598422b19fde99b1d0bfa073f11a`.

That is one sample and does not establish support for all HP SoftPaqs. The
extractor only recognizes flat `.bin` files in embedded Microsoft Cabinets;
other wrapper or payload formats are unsupported. It does not determine which
computer models are compatible with the extracted image or assess the image's
contents.

Run the standalone tests with:

```powershell
node --test .\extract-bios.test.mjs
```
