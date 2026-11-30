import path from 'node:path';
import { app, BrowserWindow, protocol, session, ipcMain, shell } from 'electron';
import { readFile } from 'fs/promises';
import fs from 'fs';
import isDev from 'electron-is-dev';
import { startSequelize } from './sequelize/index.js';
import { initServices } from './service/index.js';
import { initConfig } from './config.js';
import lookupService from './service/LookupService.js';
import dbService from './service/DBService.js';
import './scripts/docReader.js';
import './scripts/jsonReader.js';
import pkg from 'electron-updater';
const { autoUpdater } = pkg;
import log from 'electron-log';
import { compareVersions } from './lib/changelog.js';
import releaseNotesService from './service/ReleaseNotesService.js';
import { guardLinkNavigation } from './lib/linkNavigation.js';

import { fileURLToPath } from 'url';

// Configure auto-updater logging
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = 'info';
autoUpdater.autoDownload = false;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ✅ MEDIA STREAMING DEBUG: Set to true to enable detailed logging
const DEBUG_MEDIA_STREAMING = false;

console.log('main.js running')
console.log('dirname: ', __dirname)

let mainWindow;

// ==================== .blt FILE OPEN (click-to-open) ====================
// Lets a double-clicked / "Open with" .blt import into the library. macOS
// delivers the path via the 'open-file' event; Windows/Linux pass it as a
// launch argument (and, for an already-running instance, via 'second-instance'
// argv). The renderer shows a confirmation modal before applying (the apply
// itself runs via the 'sharing/importBundle' IPC).
//
// Two hand-off paths, because cold launch is racy:
//   - COLD LAUNCH (pull): the launch path lands before the renderer has
//     registered its IPC listener, so pushing would drop the message. Instead
//     the renderer *pulls* via 'sharing/takePendingBlt' right after it mounts
//     its listeners. That call also drains the initial argv exactly once.
//   - ALREADY RUNNING (push): the listener is already up, so 'open-file' /
//     'second-instance' paths are pushed straight to the renderer.

let rendererReady = false;
let pendingBltPath = null;
let initialArgvChecked = false;

function findBltInArgv(argv) {
  if (!Array.isArray(argv)) return null;
  return argv.find((a) => typeof a === 'string' && a.toLowerCase().endsWith('.blt')) || null;
}

function requestBltOpen(filePath) {
  if (!filePath || !mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  mainWindow.webContents.send('bundle-open-request', filePath);
}

function handleOpenBlt(filePath) {
  if (!filePath) return;
  // Only push once the renderer has pulled (so we know its listener is up).
  if (rendererReady && mainWindow) requestBltOpen(filePath);
  else pendingBltPath = filePath;
}

// Renderer calls this once on mount, after registering its listener. Returns
// (and clears) any queued path: one captured by 'open-file'/'second-instance'
// before the renderer was ready, or the initial launch argv (consumed once so
// a renderer reload / HMR doesn't re-trigger the same file). Marks the renderer
// ready so subsequent paths are pushed instead of queued.
ipcMain.handle('sharing/takePendingBlt', () => {
  rendererReady = true;
  let p = pendingBltPath;
  pendingBltPath = null;
  if (!p && !initialArgvChecked) p = findBltInArgv(process.argv);
  initialArgvChecked = true;
  return p || null;
});

// 'open-file' can fire before the app is ready, so register it eagerly.
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  handleOpenBlt(filePath);
});

// Single-instance only in production: a second launch (double-clicking another
// .blt) hands the file to the running instance instead of spawning a duplicate.
// Skipped in dev so the installed app and `npm run dev` can run side by side
// (the lock identity is shared via userData, so it would otherwise quit one).
if (!isDev) {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
  }
  app.on('second-instance', (_event, argv) => {
    handleOpenBlt(findBltInArgv(argv));
  });
}

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    title: 'Bulutlar',
    backgroundColor: '#000000', // Set window background to black immediately
    show: false, // Don't show window until ready
    // frame: false, // Hide the default title bar
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true, // Re-enable sandbox for security
      webSecurity: true, // Keep web security disabled
      nodeIntegration: false,
      cache: false, // Disable cache completely
    },
  })

  mainWindow.setMenuBarVisibility(false);

  // Links clicked in the app (e.g. pasted web links in articles) must not open a
  // new window of the app or replace its page: web links go to the default browser.
  guardLinkNavigation(mainWindow.webContents, (url) => shell.openExternal(url));

  // Show window only when ready to prevent white flash
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.loadURL(
    isDev
      ? 'http://localhost:3000' // Development URL
      : `file://${path.join(__dirname, '../build/index.html')}` // Production URL there is a problem here, it opens empty
  );

  // if (isDev) {
  //   mainWindow.webContents.openDevTools({ mode: 'detach' });
  // }
}

// const handleStreak = async () => {
//   await lookupService.getOrCreateLookup('streak', 1);
//   const today = lookupService.removeTimeFromDate(new Date());
//   const lastActiveDateLookup = await lookupService.getOrCreateLookup('lastActiveDate', today);
//   const streakStartDateLookup = await lookupService.getOrCreateLookup('streakStartDate', today);

//   const lastActiveDate = lookupService.removeTimeFromDate(new Date(lastActiveDateLookup.value));
//   const streakStartDate = lookupService.removeTimeFromDate(new Date(streakStartDateLookup.value));

//   const differenceToLastActiveDateInDays = Math.floor((today - lastActiveDate) / (1000 * 3600 * 24));
//   const differenceToStreakStartDateInDays = Math.floor((today - streakStartDate) / (1000 * 3600 * 24));

//   if (differenceToLastActiveDateInDays > 1) {
//     lookupService.updateValue('streak', 1);
//     lookupService.updateValue('streakStartDate', today);
//   } else {
//     lookupService.updateValue('streak', differenceToStreakStartDateInDays + 1);
//   }
// };

const handleDBVersion = async () => {
  const dbVersion = await lookupService.getOrCreateLookup('dbVersion', '1.0.0');
  if (dbVersion)
    console.info('dbVersion: ', dbVersion.value);
  else
    console.info('dbVersion not found');
}

// Register custom protocol scheme as privileged before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media-file',
    privileges: {
      secure: true,
      standard: true,
      stream: true,
      supportsFetchAPI: true,
      corsEnabled: false
    }
  }
]);

app.whenReady().then(async () => {
  // Clear all cache and storage data on startup to prevent stale content
  console.log('🧹 Clearing cache and storage data...');
  await session.defaultSession.clearCache();
  await session.defaultSession.clearStorageData();
  console.log('✅ Cache cleared successfully');

  // Register a modern file protocol handler using protocol.handle with streaming support
  protocol.handle('media-file', async (request) => {
    try {
      if (DEBUG_MEDIA_STREAMING) console.log('🎵 Protocol handler received request:', request.url);
      
      const url = new URL(request.url);
      let filePath = url.pathname;
      
      if (DEBUG_MEDIA_STREAMING) {
        console.log('🎵 URL parts:');
        console.log('  - hostname:', url.hostname);
        console.log('  - pathname:', url.pathname);
      }
      
      // Handle different URL formats based on platform
      if (process.platform === 'win32') {
        // Windows: Handle drive letters in URL
        if (url.hostname && url.hostname.length === 1) {
          // Format: media-file://c/Users/... -> c:/Users/...
          filePath = url.hostname + ':' + url.pathname;
        } else {
          // Format: media-file:///C:/Users/... -> C:/Users/...
          // Remove leading slash
          if (filePath.startsWith('/')) {
            filePath = filePath.substring(1);
          }
        }
        // Convert forward slashes back to backslashes for Windows
        filePath = filePath.replace(/\//g, '\\');
      } else {
        // macOS/Linux: Handle different URL formats
        if (url.hostname && url.hostname !== '') {
          // Format: media-file://users/trxrg/Desktop/... -> /users/trxrg/Desktop/...
          // Reconstruct the full path by combining hostname and pathname
          filePath = '/' + url.hostname + url.pathname;
        }
        // else: Format: media-file:///absolute/path -> pathname already contains the absolute path
      }
      
      // Decode URL-encoded characters (spaces, special chars, etc.)
      filePath = decodeURIComponent(filePath);
      
      if (DEBUG_MEDIA_STREAMING) {
        console.log('🎵 Final file path:', filePath);
        console.log('🎵 Is absolute path?', path.isAbsolute(filePath));
      }
      
      // Security check - ensure the file path is absolute
      if (!path.isAbsolute(filePath)) {
        console.error('❌ File path is not absolute:', filePath);
        return new Response('File not found', { status: 404 });
      }
      
      // Check if file exists
      if (!fs.existsSync(filePath)) {
        console.error('❌ File does not exist:', filePath);
        return new Response('File not found', { status: 404 });
      }
      
      if (DEBUG_MEDIA_STREAMING) console.log('✅ Serving media file:', filePath);
      
      // Get file stats for size and streaming support
      const stats = fs.statSync(filePath);
      const fileSize = stats.size;
      
      // Get the MIME type based on file extension
      const ext = path.extname(filePath).toLowerCase();
      const mimeTypes = {
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.ogg': 'video/ogg',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.m4a': 'audio/mp4'
      };
      const mimeType = mimeTypes[ext] || 'application/octet-stream';
      
      // Handle range requests for video streaming
      const range = request.headers.get('range');
      if (DEBUG_MEDIA_STREAMING) console.log(`🎵 Received request with range header: "${range}"`);
      
      if (range) {
        // Parse range header (e.g., "bytes=0-1023")
        const ranges = range.replace('bytes=', '').split('-');
        const start = parseInt(ranges[0], 10) || 0;
        let end = parseInt(ranges[1], 10);
        
        // ✅ ELECTRON-SPECIFIC: Don't artificially limit ranges in Electron
        // Electron's protocol handler expects complete range responses
        if (isNaN(end) || end >= fileSize) {
            end = fileSize - 1;
        }
        
        const chunkSize = (end - start) + 1;
        if (DEBUG_MEDIA_STREAMING) console.log(`🎵 Range request: ${start}-${end}/${fileSize} (${(chunkSize / 1024 / 1024).toFixed(1)}MB)`);
        
        // ✅ ELECTRON INSIGHT: Let Electron handle the streaming, just provide the data correctly
        
        // ✅ MEMORY EFFICIENT: Create a readable stream with controlled buffer size
        const stream = fs.createReadStream(filePath, { 
          start, 
          end,
          highWaterMark: 128 * 1024 // ✅ Increase to 128KB for smoother flow
        });
        
        // Convert Node.js readable stream to web ReadableStream with backpressure control
        let backpressure = false;
        const readableStream = new ReadableStream({
          start(controller) {
            let streamClosed = false;
            
            stream.on('data', (chunk) => {
              if (!streamClosed && !backpressure) {
                try {
                  controller.enqueue(new Uint8Array(chunk));
                  
                  // ✅ MEMORY CONTROL: Check if we need to pause the stream
                  if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                    backpressure = true;
                    stream.pause();
                    // Reduced logging to avoid spam
                  }
                } catch (error) {
                  if (!streamClosed) {
                    console.error('Error enqueueing chunk:', error);
                    streamClosed = true;
                    stream.destroy();
                  }
                }
              }
            });
            
            stream.on('end', () => {
              if (!streamClosed) {
                streamClosed = true;
                try {
                  controller.close();
                } catch (error) {
                  console.error('Error closing controller:', error);
                }
              }
            });
            
            stream.on('error', (error) => {
              if (!streamClosed) {
                streamClosed = true;
                console.error('Stream error:', error);
                try {
                  controller.error(error);
                } catch (controllerError) {
                  console.error('Error setting controller error:', controllerError);
                }
              }
            });
          },
          
          pull(controller) {
            // ✅ BACKPRESSURE CONTROL: Resume stream when buffer has space
            if (backpressure && controller.desiredSize !== null && controller.desiredSize > 0) {
              backpressure = false;
              stream.resume();
              // Reduced logging to avoid spam
            }
          },
          
          cancel() {
            stream.destroy();
          }
        });
        
        return new Response(readableStream, {
          status: 206, // Partial Content
          headers: {
            'Content-Type': mimeType,
            'Content-Length': chunkSize.toString(),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
          }
        });
      } else {
        // ✅ NO RANGE REQUEST: For large files, force a range request by sending partial content headers
        // This prevents loading entire files when no range is specified
        if (fileSize > 1024 * 1024) { // Files larger than 1MB
          if (DEBUG_MEDIA_STREAMING) console.log(`🎵 No range request for large file (${(fileSize / 1024 / 1024).toFixed(1)}MB), sending partial response`);
          
          // Send the first 64KB as a partial response to encourage range requests
          const end = Math.min(65535, fileSize - 1);
          const stream = fs.createReadStream(filePath, { start: 0, end });
          
          const readableStream = new ReadableStream({
            start(controller) {
              let streamClosed = false;
              
              stream.on('data', (chunk) => {
                if (!streamClosed) {
                  try {
                    controller.enqueue(new Uint8Array(chunk));
                  } catch (error) {
                    if (!streamClosed) {
                      console.error('Error enqueueing chunk:', error);
                      streamClosed = true;
                      stream.destroy();
                    }
                  }
                }
              });
              
              stream.on('end', () => {
                if (!streamClosed) {
                  streamClosed = true;
                  try {
                    controller.close();
                  } catch (error) {
                    console.error('Error closing controller:', error);
                  }
                }
              });
              
              stream.on('error', (error) => {
                if (!streamClosed) {
                  streamClosed = true;
                  console.error('Stream error:', error);
                  try {
                    controller.error(error);
                  } catch (controllerError) {
                    console.error('Error setting controller error:', controllerError);
                  }
                }
              });
            },
            
            cancel() {
              stream.destroy();
            }
          });
          
          return new Response(readableStream, {
            status: 206, // Partial Content
            headers: {
              'Content-Type': mimeType,
              'Content-Length': (end + 1).toString(),
              'Content-Range': `bytes 0-${end}/${fileSize}`,
              'Accept-Ranges': 'bytes',
            }
          });
        } else {
          // Small files: serve completely
          if (DEBUG_MEDIA_STREAMING) console.log(`🎵 Small file (${(fileSize / 1024).toFixed(1)}KB), serving completely`);
        }
        
        // Convert Node.js readable stream to web ReadableStream with proper cleanup
        const readableStream = new ReadableStream({
          start(controller) {
            let streamClosed = false;
            
            stream.on('data', (chunk) => {
              if (!streamClosed) {
                try {
                  controller.enqueue(new Uint8Array(chunk));
                } catch (error) {
                  if (!streamClosed) {
                    console.error('Error enqueueing chunk:', error);
                    streamClosed = true;
                    stream.destroy();
                  }
                }
              }
            });
            
            stream.on('end', () => {
              if (!streamClosed) {
                streamClosed = true;
                try {
                  controller.close();
                } catch (error) {
                  console.error('Error closing controller:', error);
                }
              }
            });
            
            stream.on('error', (error) => {
              if (!streamClosed) {
                streamClosed = true;
                console.error('Stream error:', error);
                try {
                  controller.error(error);
                } catch (controllerError) {
                  console.error('Error setting controller error:', controllerError);
                }
              }
            });
          },
          
          cancel() {
            stream.destroy();
          }
        });
        
        return new Response(readableStream, {
          headers: {
            'Content-Type': mimeType,
            'Content-Length': fileSize.toString(),
            'Accept-Ranges': 'bytes',
          }
        });
      }
      
    } catch (error) {
      console.error('❌ Error in protocol handler:', error.message);
      return new Response('Internal server error', { status: 500 });
    }
  });

  console.log('Custom media-file protocol registered successfully');
  
  console.info('main.js in when ready')
  initConfig();
  await startSequelize();
  // await initDB();
  await dbService.runStartupMigrations();
  initServices();
  // handleStreak();
  handleDBVersion();

  // require('./scripts/dateConverter'); // TODO DELETE

  createWindow();
  
  console.info('App started main.js');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// ==================== AUTO-UPDATER ====================

// IPC handler to check for updates
ipcMain.handle('updater/checkForUpdates', async () => {
  if (isDev) {
    log.info('Skipping update check in development mode');
    return { updateAvailable: false, isDev: true };
  }
  
  try {
    log.info('Checking for updates...');
    const result = await autoUpdater.checkForUpdates();
    const currentVersion = app.getVersion();
    const newVersion = result?.updateInfo?.version;
    const updateAvailable = Boolean(
      newVersion && compareVersions(currentVersion, newVersion) < 0,
    );

    let releaseNotes = null;
    if (updateAvailable) {
      releaseNotes = await releaseNotesService.getCumulativeNotes(currentVersion, newVersion);
      if (!releaseNotes) {
        releaseNotes = result?.updateInfo?.releaseNotes ?? null;
      }
    }

    return {
      updateAvailable,
      currentVersion,
      newVersion,
      releaseNotes,
    };
  } catch (error) {
    log.error('Error checking for updates:', error);
    throw error;
  }
});

// IPC handler to download update
ipcMain.handle('updater/downloadUpdate', async () => {
  try {
    log.info('Downloading update...');
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (error) {
    log.error('Error downloading update:', error);
    throw error;
  }
});

// IPC handler to install update (quit and install)
ipcMain.handle('updater/installUpdate', () => {
  log.info('Installing update and restarting...');
  autoUpdater.quitAndInstall();
});

// IPC handler to get current app version
ipcMain.handle('updater/getVersion', () => {
  return app.getVersion();
});

// Auto-updater events - forward to renderer
autoUpdater.on('checking-for-update', () => {
  log.info('Checking for update...');
  if (mainWindow) {
    mainWindow.webContents.send('updater-checking');
  }
});

autoUpdater.on('update-available', async (info) => {
  log.info('Update available:', info.version);
  if (mainWindow) {
    const currentVersion = app.getVersion();
    let releaseNotes = await releaseNotesService.getCumulativeNotes(currentVersion, info.version);
    if (!releaseNotes) {
      releaseNotes = info.releaseNotes ?? null;
    }
    mainWindow.webContents.send('updater-available', { ...info, releaseNotes });
  }
});

autoUpdater.on('update-not-available', (info) => {
  log.info('Update not available');
  if (mainWindow) {
    mainWindow.webContents.send('updater-not-available', info);
  }
});

autoUpdater.on('download-progress', (progressObj) => {
  log.info(`Download progress: ${progressObj.percent}%`);
  if (mainWindow) {
    mainWindow.webContents.send('updater-progress', progressObj);
  }
});

autoUpdater.on('update-downloaded', (info) => {
  log.info('Update downloaded:', info.version);
  if (mainWindow) {
    mainWindow.webContents.send('updater-downloaded', info);
  }
});

autoUpdater.on('error', (error) => {
  log.error('Auto-updater error:', error);
  if (mainWindow) {
    mainWindow.webContents.send('updater-error', error.message);
  }
});

export {
  mainWindow,
}
