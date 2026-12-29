# Changelog

## 0.5.0

- A program that crashes now says so on Linux and macOS: the terminal shows `Segmentation fault` (or whatever ended
  the program), as a shell would. Until now it just stopped, with exit code 0.
- On Linux and macOS, the button no longer overwrites a file of yours that has the program's name. `grades.cpp` next
  to a folder called `grades`, or to a file of that name that isn't a compiled program, now builds `grades.run`;
  before, the compiler replaced the file, or failed on the folder.
- Clicking ▶ in a header explains that a header can't run by itself. It used to leave a precompiled header where the
  program belongs.
- Libraries in `cppRunButton.compilerArgs`, such as `-lncurses`, now go after the source files, where the linker
  needs them. The arguments before the first library stay in front.
- Finding the other source files of a program:
  - An `#include` inside a comment no longer counts.
  - A file reached by two paths, or written with different capitals on Windows and macOS, is compiled only once.
  - The includes of files in `cppRunButton.extraSources` are followed too.
  - Unsaved headers are saved even with `cppRunButton.followIncludes` turned off.
- Several quick clicks can no longer start two builds at once, and a click that ends in an error message no longer
  cancels a build that is underway.
- Options in `cppRunButton.compilerArgs` that leave no program to run, such as `-c` or `-fsyntax-only`, now give a
  message. So does a compiler that finishes without making a program, or an antivirus that removes it. Until now the
  button could hang, or run the program of an earlier build.
- Windows: a compiler that isn't on your `PATH` now finds its own DLLs, and so do the programs it builds. Clicking
  again while a program runs waits until Windows has released its `.exe`.
- Relative paths in `cppRunButton.compilerArgs`, such as `-Iinclude`, start from the file's folder even when no folder
  is open. They used to start from your home folder, and still do with a compiler that is a `.cmd` or `.bat` file.
- With several folders open, each folder can have its own `cppRunButton` settings.
- `cppRunButton.compiler` works with the quotes that "Copy as path" adds, and `c_cpp_properties.json` is read even
  with a comment after a trailing comma.

## 0.4.0

- Programs split over several files now build: for each `#include "x.h"`, the matching `x.cpp` (or `.cc`, `.cxx`)
  next to the header is compiled and linked too, following includes through those files as well. On by default;
  set `cppRunButton.followIncludes` to `false` to compile only the open file.
- New `cppRunButton.extraSources` setting for source files that aren't found that way.
- Unsaved edits in the included headers and sources are saved before the build, as the open file already was.

## 0.3.0

- `cppRunButton.clearTerminal` setting: set it to `false` to keep the output of earlier runs in the terminal
  instead of clearing it on each click. Clearing stays the default.
- README: separate setup steps for native Windows and for WSL.

## 0.2.1

- New icon: "C++" in terminal green, where the second + is cut through a ▶ button.

## 0.2.0

- Works alongside Microsoft's C/C++ extension:
  - Uses the compiler it is set up with (`c_cpp_properties.json`, then `C_Cpp.default.compilerPath`) when `g++`
    isn't on `PATH`.
  - Offers once to hide its Run button, so there aren't two in the title bar.
- `cppRunButton.compiler` is now empty by default, meaning "find one"; setting it still forces that compiler.

## 0.1.0

- First release: a ▶ button that saves, compiles and runs the open C++ file in the terminal panel.
- `cppRunButton.compiler` and `cppRunButton.compilerArgs` settings.
- Works with no folder open, running the program from the source file's folder.
- Clicking again stops a program that is still running before rebuilding.
