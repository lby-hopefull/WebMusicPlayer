This project contains the following third-party components:

Bootstrap Icons
---------------
Copyright (c) 2019-2024 The Bootstrap Authors
https://github.com/twbs/icons

The glyphs in the inline sprite block at the top of `music.html` are taken from Bootstrap Icons
v1.13.1 and trimmed to the icons this project actually uses.

This component is provided under the MIT License.
For more information, please visit: https://opensource.org/licenses/MIT

jsmediatags
-----------
Copyright (c) 2008 Jacob Seidelin
Copyright (c) 2009 Opera Software ASA
Copyright (c) 2010 Joshua Kifer
Copyright (c) 2015 António Afonso

This component is provided under the MIT License.
For more information, please visit: https://opensource.org/licenses/MIT

ColorThief
----------
Copyright (c) 2015 Lokesh Dhakar
https://github.com/lokesh/color-thief

Vendored as `js/color-thief.min.js` and used to extract the dominant colours of the album cover
for the background colour blobs.

This component is provided under the MIT License.
For more information, please visit: https://opensource.org/licenses/MIT

liquid-glass-webgl
------------------
Copyright (c) 2025 Qingyu (Zack) Zhang
https://github.com/Zqysl/liquid-glass-webgl

The WebGL renderer and the four GLSL shaders (two-pass Gaussian blur and rounded-box edge
refraction) in `js/liquid-glass.js` are adapted from this project (MIT), with the following
changes: a single shared WebGL context serves all glass surfaces; the background texture is
painted from the cover-derived `#ambient` colour blobs instead of an image; and the compose
shader takes an additional tint uniform so the glass keeps this app's translucent surface.

This component is provided under the MIT License.
For more information, please visit: https://opensource.org/licenses/MIT

MIT License Text:
Permission is hereby granted, free of charge, to any person obtaining a copy of 
this software and associated documentation files (the “Software”), to deal in 
the Software without restriction, including without limitation the rights to 
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies 
of the Software, and to permit persons to whom the Software is furnished to do 
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all 
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR 
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, 
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE 
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER 
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, 
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE 
SOFTWARE.
