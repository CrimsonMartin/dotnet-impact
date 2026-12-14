# Third-party notices

Impact builds its .NET helpers from source on first use; the NuGet packages
they reference are restored then, from nuget.org, under their own licenses.
The file-capture helper (`helper-capture/`, docs/file-capture.md) copies the
following into its build output and loads it into test processes.

## Harmony (Lib.Harmony 2.4.3 and 3.0.0-rc.11)

https://github.com/pardeike/Harmony

MIT License

Copyright (c) 2017 Andreas Pardeike

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Harmony includes MonoMod (MIT, Copyright (c) 2018 Maik Macho and collaborators,
https://github.com/MonoMod/MonoMod) and Mono.Cecil (MIT, Copyright (c) 2008 -
2015 Jb Evain, Copyright (c) 2008 - 2011 Novell, Inc.), merged into
`0Harmony.dll` under the same MIT terms.
