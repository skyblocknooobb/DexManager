# DexManager

A manual ART app compilation manager for rooted Android devices.

## Features
- List installed packages
- Compile one app using verify, quicken (where supported), speed-profile, or speed
- Reset app compilation using the package manager
- No automatic compilation on boot

## Status
Experimental. The WebUI targets KernelSU-compatible WebUI implementations. Android and root-manager compatibility has not been verified. Compilation modes and package-manager commands vary by Android version.

## Safety
Compilation can consume storage, battery and time. Do not run on critical system packages without a recovery plan. This module does not modify boot scripts or run on startup.

## Installation
Package module.prop, customize.sh, dexmanager.sh and webroot/ into a ZIP, preserving paths, then install using a compatible root manager.
