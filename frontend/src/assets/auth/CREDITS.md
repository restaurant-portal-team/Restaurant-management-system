# Authentication carousel photographs

Approved by the human owner on 2026-12-25 (Maintenance Phase 4, Gate 2). They are self-hosted and bundled by Vite,
so the page never requests an image from another site. Neither licence requires attribution; it is recorded here
for provenance.

| File stem | Photographer | Source page | Licence |
|---|---|---|---|
| plating | Alfonso Betancourt | https://unsplash.com/photos/chef-carefully-plating-a-gourmet-dish-with-tweezers-q4nWGwVM2Vk | Unsplash License |
| dining-room | Diego Arenas de Rodrigo | https://unsplash.com/photos/warmly-lit-restaurant-interior-with-exposed-brick-walls-jJiPAKkY_-o | Unsplash License |
| service | Klaudia Rak | https://www.pexels.com/photo/gourmet-dining-experience-with-elegant-plating-38431749/ | Pexels License |
| signature | Szymon Shields | https://www.pexels.com/photo/exquisite-gourmet-dish-in-tokyo-fine-dining-setting-35420067/ | Pexels License |
| evening | Robert \| Visual Diary | https://unsplash.com/photos/restaurant-tables-and-chairs-with-warm-lighting-Pgu0wF6EOOE | Unsplash License |

Licence terms, in short:

- **Unsplash License** (https://unsplash.com/license): free for commercial use, with no permission or attribution
  needed. You may not sell the photos unaltered, or use them to build a similar or competing service.
- **Pexels License** (https://www.pexels.com/license/): free to use, with no attribution needed. You may not imply
  endorsement by the people shown or the author, sell the photos unaltered, or use them as a trademark.

All five were checked on their source pages as free licences (not Unsplash+). The chef photo is cropped so that no
face shows.

## Processing

The sharp library already installed in the backend did all the work. Each photo was cropped to 4:5 around its
subject and given the same gentle grade (saturation 0.94; plating brightness 0.88, signature 1.04). It was then
encoded at 1600 x 2000 and 800 x 1000 as AVIF and WebP, with all metadata removed (no EXIF, no ICC). AVIF is
preferred and WebP is the fallback; each slide's gradient shows while the photo loads or if it fails.

SHA-256 of the downloaded originals (Unsplash files from images.unsplash.com at 3000 px wide; Pexels files at full
size):

- plating `e75b5435a8dbf291ac42064926e97f396025a984f0dc3d2dcad27bacc4e757f6`
- dining-room `cbca1b864f9c73dbfb9c333f485e68ed6620f10d5c1cbc44128a24e577f39593`
- service `f35c28386a2eac71d0075cfe474507cb5d49e5cc5fd8be36dfbb647c40ab2fd9`
- signature `f21d3233b444f116d7c2e8d83281f124106ddeb20a01acbfa82686d1f0d58933`
- evening `a697ccb97b8e36ea9ab80cc4482196de6c7910763cfe2e90159261ea0b6252a2`
