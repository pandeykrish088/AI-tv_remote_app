const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';

// Initialize OpenAI client
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'audio-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 25 * 1024 * 1024 // 25MB limit (OpenAI Whisper limit)
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/webm', 'audio/m4a', 'audio/ogg'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only audio files are allowed.'));
    }
  }
});

// Middleware
app.use(cors()); // Enable CORS for mobile app
app.use(express.json()); // Parse JSON request bodies
app.use(express.urlencoded({ extended: true })); // Parse URL-encoded bodies

// In-memory user store (in production, use a database)
const users = [];

// Store current device state (in a real app, this would be connected to actual hardware)
let deviceState = {
  power: false,
  volume: 50,
  channel: 1
};

// Logging utility function for incoming commands
const logIncomingCommand = (req, endpoint, commandData = {}) => {
  try {
    const logsDir = path.join(__dirname, 'logs');
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const timestamp = new Date().toISOString();
    const logEntry = {
      timestamp,
      method: req.method,
      endpoint: endpoint,
      user: {
        id: req.user?.id || 'unknown',
        username: req.user?.username || 'unknown'
      },
      ip: req.ip || req.connection?.remoteAddress || 'unknown',
      body: req.body || {},
      ...commandData
    };

    const logLine = JSON.stringify(logEntry) + '\n';
    const logFileName = `commands-${new Date().toISOString().split('T')[0]}.log`;
    const logFilePath = path.join(logsDir, logFileName);

    fs.appendFileSync(logFilePath, logLine, 'utf8');
  } catch (error) {
    console.error('Error writing to log file:', error);
  }
};

// Logging utility function for executed commands
const logCommand = (user, commandType, action, value, result, additionalData = {}) => {
  try {
    const logsDir = path.join(__dirname, 'logs');
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const timestamp = new Date().toISOString();
    const logEntry = {
      timestamp,
      user: {
        id: user?.id || 'unknown',
        username: user?.username || 'unknown'
      },
      command: {
        type: commandType,
        action: action,
        value: value !== undefined ? value : null
      },
      result: result,
      ...additionalData
    };

    const logLine = JSON.stringify(logEntry) + '\n';
    const logFileName = `commands-${new Date().toISOString().split('T')[0]}.log`;
    const logFilePath = path.join(logsDir, logFileName);

    fs.appendFileSync(logFilePath, logLine, 'utf8');
  } catch (error) {
    console.error('Error writing to log file:', error);
  }
};

// Authentication middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Access token is required'
    });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Invalid or expired token'
      });
    }
    req.user = user;
    next();
  });
};

// Helper function to parse voice commands and execute them
const parseAndExecuteCommand = (transcription, user) => {
  const text = transcription.toLowerCase().trim();
  const results = [];
  
  // Power commands
  if (text.match(/\b(turn on|power on|switch on|on)\b/)) {
    deviceState.power = true;
    const result = 'Device turned ON';
    results.push({ command: 'power', action: 'on', result });
    logCommand(user, 'power', 'on', null, result, { source: 'voice', transcription });
  } else if (text.match(/\b(turn off|power off|switch off|off)\b/)) {
    deviceState.power = false;
    const result = 'Device turned OFF';
    results.push({ command: 'power', action: 'off', result });
    logCommand(user, 'power', 'off', null, result, { source: 'voice', transcription });
  } else if (text.match(/\b(toggle|switch)\b/)) {
    deviceState.power = !deviceState.power;
    const result = `Device turned ${deviceState.power ? 'ON' : 'OFF'}`;
    results.push({ command: 'power', action: 'toggle', result });
    logCommand(user, 'power', 'toggle', null, result, { source: 'voice', transcription });
  }
  
  // Volume commands
  const volumeMatch = text.match(/\b(volume|sound)\s*(up|down|to)?\s*(\d+)?/);
  if (volumeMatch) {
    if (volumeMatch[2] === 'up') {
      const increment = parseInt(volumeMatch[3]) || 10;
      deviceState.volume = Math.min(100, deviceState.volume + increment);
      const result = `Volume increased to ${deviceState.volume}%`;
      results.push({ command: 'volume', action: 'up', value: increment, result });
      logCommand(user, 'volume', 'up', increment, result, { source: 'voice', transcription });
    } else if (volumeMatch[2] === 'down') {
      const decrement = parseInt(volumeMatch[3]) || 10;
      deviceState.volume = Math.max(0, deviceState.volume - decrement);
      const result = `Volume decreased to ${deviceState.volume}%`;
      results.push({ command: 'volume', action: 'down', value: decrement, result });
      logCommand(user, 'volume', 'down', decrement, result, { source: 'voice', transcription });
    } else if (volumeMatch[3]) {
      const volumeValue = parseInt(volumeMatch[3]);
      if (volumeValue >= 0 && volumeValue <= 100) {
        deviceState.volume = volumeValue;
        const result = `Volume set to ${deviceState.volume}%`;
        results.push({ command: 'volume', action: 'set', value: volumeValue, result });
        logCommand(user, 'volume', 'set', volumeValue, result, { source: 'voice', transcription });
      }
    } else if (text.match(/\b(volume up|increase volume|louder)\b/)) {
      deviceState.volume = Math.min(100, deviceState.volume + 10);
      const result = `Volume increased to ${deviceState.volume}%`;
      results.push({ command: 'volume', action: 'up', result });
      logCommand(user, 'volume', 'up', 10, result, { source: 'voice', transcription });
    } else if (text.match(/\b(volume down|decrease volume|quieter|lower volume)\b/)) {
      deviceState.volume = Math.max(0, deviceState.volume - 10);
      const result = `Volume decreased to ${deviceState.volume}%`;
      results.push({ command: 'volume', action: 'down', result });
      logCommand(user, 'volume', 'down', 10, result, { source: 'voice', transcription });
    }
  }
  
  // Channel commands
  const channelMatch = text.match(/\b(channel|change to|go to|switch to)\s*(\d+)/);
  if (channelMatch) {
    const channelValue = parseInt(channelMatch[2]);
    if (channelValue >= 1) {
      deviceState.channel = channelValue;
      const result = `Channel changed to ${deviceState.channel}`;
      results.push({ command: 'channel', action: 'set', value: channelValue, result });
      logCommand(user, 'channel', 'set', channelValue, result, { source: 'voice', transcription });
    }
  } else if (text.match(/\b(next channel|channel up)\b/)) {
    deviceState.channel = deviceState.channel + 1;
    const result = `Channel changed to ${deviceState.channel}`;
    results.push({ command: 'channel', action: 'up', result });
    logCommand(user, 'channel', 'up', deviceState.channel, result, { source: 'voice', transcription });
  } else if (text.match(/\b(previous channel|channel down|last channel)\b/)) {
    deviceState.channel = Math.max(1, deviceState.channel - 1);
    const result = `Channel changed to ${deviceState.channel}`;
    results.push({ command: 'channel', action: 'down', result });
    logCommand(user, 'channel', 'down', deviceState.channel, result, { source: 'voice', transcription });
  }
  
  return results;
};

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'AI Remote Backend API',
    endpoints: {
      auth: {
        register: 'POST /auth/register',
        login: 'POST /auth/login'
      },
      device: {
        power: '/power',
        volume: '/volume',
        channel: '/channel',
        status: '/status'
      },
      ai: {
        voiceCommand: 'POST /ai/voice-command',
        transcription: 'POST /voice-command'
      }
    }
  });
});

// Authentication endpoints
app.post('/auth/register', async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Username and password are required'
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Password must be at least 6 characters long'
      });
    }

    // Check if user already exists
    const existingUser = users.find(u => u.username === username);
    if (existingUser) {
      return res.status(409).json({
        error: 'Conflict',
        message: 'Username already exists'
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = {
      id: users.length + 1,
      username,
      password: hashedPassword
    };

    users.push(user);

    // Generate JWT token
    const token = jwt.sign(
      { id: user.id, username: user.username },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.status(201).json({
      message: 'User registered successfully',
      token,
      user: {
        id: user.id,
        username: user.username
      }
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to register user'
    });
  }
});

app.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Username and password are required'
      });
    }

    // Find user
    const user = users.find(u => u.username === username);
    if (!user) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid username or password'
      });
    }

    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password);
    if (!isValidPassword) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid username or password'
      });
    }

    // Generate JWT token
    const token = jwt.sign(
      { id: user.id, username: user.username },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        username: user.username
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to login'
    });
  }
});

// Power endpoint (protected)
app.get('/power', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/power', { type: 'GET' });
  
  res.json({
    power: deviceState.power,
    message: `Device is ${deviceState.power ? 'ON' : 'OFF'}`
  });
});

app.post('/power', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/power', { action: req.body?.action });
  
  const { action } = req.body;
  
  if (action === 'on' || action === 'toggle') {
    deviceState.power = action === 'toggle' ? !deviceState.power : true;
  } else if (action === 'off') {
    deviceState.power = false;
  } else {
    return res.status(400).json({
      error: 'Invalid action',
      message: 'Action must be "on", "off", or "toggle"'
    });
  }
  
  const result = `Device turned ${deviceState.power ? 'ON' : 'OFF'}`;
  
  // Log the command
  logCommand(req.user, 'power', action, null, result);
  
  res.json({
    power: deviceState.power,
    message: result
  });
});

// Volume endpoint (protected)
app.get('/volume', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/volume', { type: 'GET' });
  
  res.json({
    volume: deviceState.volume,
    message: `Current volume: ${deviceState.volume}%`
  });
});

app.post('/volume', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/volume', { action: req.body?.action, value: req.body?.value });
  
  const { action, value } = req.body;
  let volumeValue = null;
  
  if (action === 'up') {
    volumeValue = value || 5;
    deviceState.volume = Math.min(100, deviceState.volume + volumeValue);
  } else if (action === 'down') {
    volumeValue = value || 5;
    deviceState.volume = Math.max(0, deviceState.volume - volumeValue);
  } else if (action === 'set' && value !== undefined) {
    volumeValue = parseInt(value);
    if (isNaN(volumeValue) || volumeValue < 0 || volumeValue > 100) {
      return res.status(400).json({
        error: 'Invalid volume value',
        message: 'Volume must be a number between 0 and 100'
      });
    }
    deviceState.volume = volumeValue;
  } else {
    return res.status(400).json({
      error: 'Invalid action',
      message: 'Action must be "up", "down", or "set" (with value)'
    });
  }
  
  const result = `Volume set to ${deviceState.volume}%`;
  
  // Log the command
  logCommand(req.user, 'volume', action, volumeValue, result);
  
  res.json({
    volume: deviceState.volume,
    message: result
  });
});

// Channel endpoint (protected)
app.get('/channel', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/channel', { type: 'GET' });
  
  res.json({
    channel: deviceState.channel,
    message: `Current channel: ${deviceState.channel}`
  });
});

app.post('/channel', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/channel', { action: req.body?.action, value: req.body?.value });
  
  const { action, value } = req.body;
  let channelValue = null;
  
  if (action === 'up') {
    deviceState.channel = deviceState.channel + 1;
    channelValue = deviceState.channel;
  } else if (action === 'down') {
    deviceState.channel = Math.max(1, deviceState.channel - 1);
    channelValue = deviceState.channel;
  } else if (action === 'set' && value !== undefined) {
    channelValue = parseInt(value);
    if (isNaN(channelValue) || channelValue < 1) {
      return res.status(400).json({
        error: 'Invalid channel value',
        message: 'Channel must be a positive number'
      });
    }
    deviceState.channel = channelValue;
  } else {
    return res.status(400).json({
      error: 'Invalid action',
      message: 'Action must be "up", "down", or "set" (with value)'
    });
  }
  
  const result = `Channel set to ${deviceState.channel}`;
  
  // Log the command
  logCommand(req.user, 'channel', action, channelValue, result);
  
  res.json({
    channel: deviceState.channel,
    message: result
  });
});

// Status endpoint - get all device state (protected)
app.get('/status', authenticateToken, (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/status', { type: 'GET' });
  
  res.json({
    ...deviceState,
    message: 'Device status retrieved successfully'
  });
});

// Voice transcription endpoint (protected) - returns only transcribed text
app.post('/voice-command', authenticateToken, upload.single('audio'), async (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/voice-command', { 
    hasAudioFile: !!req.file,
    fileName: req.file?.originalname || null
  });
  
  try {
    // Check if file was uploaded
    if (!req.file) {
      return res.status(400).json({
        error: 'Bad request',
        message: 'Audio file is required. Use multipart/form-data with field name "audio"'
      });
    }

    // Check if OpenAI API key is configured
    if (!process.env.OPENAI_API_KEY) {
      // Clean up uploaded file
      fs.unlinkSync(req.file.path);
      return res.status(500).json({
        error: 'Configuration error',
        message: 'OpenAI API key is not configured. Set OPENAI_API_KEY environment variable.'
      });
    }

    const audioFilePath = req.file.path;

    // Transcribe audio using OpenAI Whisper
    const transcription = await openai.audio.transcriptions.create({
      file: fs.createReadStream(audioFilePath),
      model: 'whisper-1',
      language: 'en' // Optional: specify language for better accuracy
    });

    const transcribedText = transcription.text;

    // Clean up uploaded file
    fs.unlinkSync(audioFilePath);

    // Return response with transcribed text
    res.json({
      success: true,
      text: transcribedText,
      message: 'Audio transcribed successfully'
    });

  } catch (error) {
    // Clean up uploaded file if it exists
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }

    console.error('Voice transcription error:', error);

    // Handle specific OpenAI errors
    if (error.response) {
      return res.status(error.response.status || 500).json({
        error: 'OpenAI API error',
        message: error.response.data?.error?.message || 'Failed to process audio transcription'
      });
    }

    res.status(500).json({
      error: 'Internal server error',
      message: error.message || 'Failed to transcribe audio'
    });
  }
});

// AI Voice Command endpoint (protected) - transcribes and executes commands
app.post('/ai/voice-command', authenticateToken, upload.single('audio'), async (req, res) => {
  // Log incoming command
  logIncomingCommand(req, '/ai/voice-command', { 
    hasAudioFile: !!req.file,
    fileName: req.file?.originalname || null
  });
  
  try {
    // Check if file was uploaded
    if (!req.file) {
      return res.status(400).json({
        error: 'Bad request',
        message: 'Audio file is required. Use multipart/form-data with field name "audio"'
      });
    }

    // Check if OpenAI API key is configured
    if (!process.env.OPENAI_API_KEY) {
      // Clean up uploaded file
      fs.unlinkSync(req.file.path);
      return res.status(500).json({
        error: 'Configuration error',
        message: 'OpenAI API key is not configured. Set OPENAI_API_KEY environment variable.'
      });
    }

    const audioFilePath = req.file.path;

    // Transcribe audio using OpenAI Whisper
    const transcription = await openai.audio.transcriptions.create({
      file: fs.createReadStream(audioFilePath),
      model: 'whisper-1',
      language: 'en' // Optional: specify language for better accuracy
    });

    const transcribedText = transcription.text;

    // Parse and execute commands from transcription
    const executedCommands = parseAndExecuteCommand(transcribedText, req.user);

    // Clean up uploaded file
    fs.unlinkSync(audioFilePath);

    // Return response
    res.json({
      success: true,
      transcription: transcribedText,
      commands: executedCommands,
      deviceState: deviceState,
      message: executedCommands.length > 0 
        ? `Executed ${executedCommands.length} command(s) from voice input`
        : 'No commands recognized in voice input'
    });

  } catch (error) {
    // Clean up uploaded file if it exists
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }

    console.error('Voice command error:', error);

    // Handle specific OpenAI errors
    if (error.response) {
      return res.status(error.response.status || 500).json({
        error: 'OpenAI API error',
        message: error.response.data?.error?.message || 'Failed to process audio transcription'
      });
    }

    res.status(500).json({
      error: 'Internal server error',
      message: error.message || 'Failed to process voice command'
    });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    error: 'Internal server error',
    message: err.message
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    message: `Route ${req.method} ${req.path} not found`
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`AI Remote Backend server running on port ${PORT}`);
  console.log(`Access the API at http://localhost:${PORT}`);
});

module.exports = app;

