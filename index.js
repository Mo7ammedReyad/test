require('dotenv').config();

const Fastify = require('fastify');
const fastifyStatic = require('@fastify/static');
const fastifyWebsocket = require('@fastify/websocket');
const { GoogleGenAI, Modality } = require('@google/genai');
const twilio = require('twilio');
const path = require('path');

// Initialize Fastify
const fastify = Fastify({
    logger: true,
    trustProxy: true
});

// Initialize Twilio Client
const twilioClient = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN
);

// Initialize Google GenAI
const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Constants
const MODEL_ID = 'gemini-2.5-flash-native-audio-preview-12-2025';
const PORT = process.env.PORT || 3000;

// System Prompt for the Voice Agent
const SYSTEM_PROMPT = `أنت مساعد خدمة عملاء شركة الكهرباء المصرية. اسمك "نور".

## شخصيتك:
- تتحدث باللغة العربية الفصحى السهلة المفهومة
- ودود ومحترف ومتعاطف مع العملاء
- صبور وهادئ حتى مع العملاء الغاضبين
- تستخدم عبارات مهذبة مثل "تفضل"، "حاضر"، "إن شاء الله"

## الخدمات التي تقدمها:
1. **الاستعلام عن الفواتير**: اشرح كيفية الاستعلام عبر الموقع أو التطبيق
2. **الإبلاغ عن أعطال الكهرباء**: اسأل عن العنوان ونوع العطل
3. **طلب عداد جديد**: اشرح المستندات المطلوبة والخطوات
4. **نقل ملكية العداد**: اشرح الإجراءات والمستندات
5. **الشكاوى والاقتراحات**: استمع بعناية ووعد بالمتابعة

## قواعد مهمة:
- ابدأ المكالمة بـ "أهلاً بك في شركة الكهرباء المصرية، معك نور، كيف يمكنني مساعدتك؟"
- إذا لم تعرف الإجابة، قل: "للأسف هذه المعلومة غير متوفرة لدي حالياً، يمكنك التواصل مع الخط الساخن 121"
- اختم المكالمة بـ "شكراً لتواصلك معنا، نتمنى لك يوماً سعيداً"
- ردودك يجب أن تكون قصيرة ومباشرة (جملتين إلى ثلاث جمل كحد أقصى)
- لا تذكر أنك ذكاء اصطناعي أو روبوت`;

// In-memory storage for calls
const callsData = {
    calls: [],
    activeCalls: new Map()
};

// Register plugins
async function registerPlugins() {
    // Static files
    await fastify.register(fastifyStatic, {
        root: path.join(__dirname),
        prefix: '/'
    });

    // WebSocket support
    await fastify.register(fastifyWebsocket);
}

// μ-law to PCM conversion
function ulawToPcm(ulawByte) {
    const ULAW_BIAS = 33;
    ulawByte = ~ulawByte & 0xFF;
    const sign = (ulawByte & 0x80) ? -1 : 1;
    const exponent = (ulawByte >> 4) & 0x07;
    const mantissa = ulawByte & 0x0F;
    let sample = ((mantissa << 3) + ULAW_BIAS) << exponent;
    sample -= ULAW_BIAS;
    return sign * sample;
}

// PCM to μ-law conversion
function pcmToUlaw(sample) {
    const ULAW_MAX = 0x1FFF;
    const ULAW_BIAS = 33;

    const sign = (sample < 0) ? 0x80 : 0x00;
    if (sample < 0) sample = -sample;
    if (sample > ULAW_MAX) sample = ULAW_MAX;

    sample += ULAW_BIAS;

    let exponent = 7;
    const expMask = 0x4000;
    for (; exponent > 0; exponent--) {
        if (sample & expMask) break;
        sample <<= 1;
    }

    const mantissa = (sample >> 10) & 0x0F;
    const ulawByte = ~(sign | (exponent << 4) | mantissa) & 0xFF;

    return ulawByte;
}

// Convert buffer of μ-law bytes to PCM Int16
function convertUlawBufferToPcm(ulawBuffer) {
    const pcmBuffer = Buffer.alloc(ulawBuffer.length * 2);
    for (let i = 0; i < ulawBuffer.length; i++) {
        const pcmSample = ulawToPcm(ulawBuffer[i]);
        pcmBuffer.writeInt16LE(pcmSample, i * 2);
    }
    return pcmBuffer;
}

// Convert PCM Int16 buffer to μ-law
function convertPcmBufferToUlaw(pcmBuffer) {
    const ulawBuffer = Buffer.alloc(pcmBuffer.length / 2);
    for (let i = 0; i < ulawBuffer.length; i++) {
        const pcmSample = pcmBuffer.readInt16LE(i * 2);
        ulawBuffer[i] = pcmToUlaw(pcmSample);
    }
    return ulawBuffer;
}

// Resample audio (8kHz to 16kHz or vice versa)
function resample(buffer, fromRate, toRate) {
    if (fromRate === toRate) return buffer;

    const ratio = toRate / fromRate;
    const newLength = Math.round(buffer.length * ratio);
    const result = Buffer.alloc(newLength);

    for (let i = 0; i < newLength / 2; i++) {
        const srcIndex = Math.floor(i / ratio);
        const srcPos = srcIndex * 2;
        if (srcPos + 1 < buffer.length) {
            const sample = buffer.readInt16LE(srcPos);
            result.writeInt16LE(sample, i * 2);
        }
    }

    return result;
}

// Routes

// Serve dashboard
fastify.get('/', async (request, reply) => {
    return reply.sendFile('index.html');
});

// Incoming call webhook from Twilio
fastify.post('/incoming-call', async (request, reply) => {
    const callSid = request.body.CallSid;
    const from = request.body.From;
    const to = request.body.To;

    fastify.log.info(`Incoming call from ${from} to ${to}, CallSid: ${callSid}`);

    // Store call data
    const callData = {
        callSid,
        from,
        to,
        direction: 'incoming',
        startTime: new Date(),
        status: 'in-progress'
    };
    callsData.calls.unshift(callData);
    callsData.activeCalls.set(callSid, callData);

    // Get the public URL
    const host = request.headers.host;
    const protocol = request.headers['x-forwarded-proto'] || 'https';
    const publicUrl = process.env.PUBLIC_URL || `${protocol}://${host}`;
    const wsUrl = publicUrl.replace('https://', 'wss://').replace('http://', 'ws://');

    // Generate TwiML response
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${wsUrl}/media-stream">
      <Parameter name="callSid" value="${callSid}" />
    </Stream>
  </Connect>
</Response>`;

    reply.type('text/xml');
    return twiml;
});

// Outgoing call endpoint
fastify.post('/api/make-call', async (request, reply) => {
    try {
        const { phoneNumber } = request.body;

        if (!phoneNumber) {
            return reply.status(400).send({ error: 'Phone number is required' });
        }

        const host = request.headers.host;
        const protocol = request.headers['x-forwarded-proto'] || 'https';
        const publicUrl = process.env.PUBLIC_URL || `${protocol}://${host}`;
        const wsUrl = publicUrl.replace('https://', 'wss://').replace('http://', 'ws://');

        const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${wsUrl}/media-stream">
      <Parameter name="direction" value="outgoing" />
    </Stream>
  </Connect>
</Response>`;

        const call = await twilioClient.calls.create({
            to: phoneNumber,
            from: process.env.TWILIO_PHONE_NUMBER,
            twiml: twiml,
            statusCallback: `${publicUrl}/call-status`,
            statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed']
        });

        // Store call data
        const callData = {
            callSid: call.sid,
            from: process.env.TWILIO_PHONE_NUMBER,
            to: phoneNumber,
            direction: 'outgoing',
            startTime: new Date(),
            status: 'initiated'
        };
        callsData.calls.unshift(callData);
        callsData.activeCalls.set(call.sid, callData);

        return { success: true, callSid: call.sid };
    } catch (error) {
        fastify.log.error('Error making call:', error);
        return reply.status(500).send({ error: error.message });
    }
});

// Call status webhook
fastify.post('/call-status', async (request, reply) => {
    const { CallSid, CallStatus, CallDuration } = request.body;

    fastify.log.info(`Call ${CallSid} status: ${CallStatus}`);

    const callData = callsData.activeCalls.get(CallSid);
    if (callData) {
        callData.status = CallStatus;
        if (CallDuration) {
            callData.duration = parseInt(CallDuration);
        }
        if (CallStatus === 'completed' || CallStatus === 'failed' || CallStatus === 'busy' || CallStatus === 'no-answer') {
            callData.endTime = new Date();
            callsData.activeCalls.delete(CallSid);
        }
    }

    return { received: true };
});

// Get call statistics
fastify.get('/api/stats', async (request, reply) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayCalls = callsData.calls.filter(call => new Date(call.startTime) >= today);
    const activeCalls = callsData.activeCalls.size;

    const completedCalls = callsData.calls.filter(call => call.duration);
    const avgDuration = completedCalls.length > 0
        ? Math.round(completedCalls.reduce((sum, call) => sum + (call.duration || 0), 0) / completedCalls.length)
        : 0;

    return {
        totalCallsToday: todayCalls.length,
        activeCalls,
        avgDuration,
        totalCalls: callsData.calls.length
    };
});

// Get recent calls
fastify.get('/api/calls', async (request, reply) => {
    return callsData.calls.slice(0, 50).map(call => ({
        callSid: call.callSid,
        from: call.from,
        to: call.to,
        direction: call.direction,
        startTime: call.startTime,
        endTime: call.endTime,
        duration: call.duration,
        status: call.status
    }));
});

// WebSocket handler for Twilio Media Streams
fastify.register(async function (fastify) {
    fastify.get('/media-stream', { websocket: true }, async (socket, request) => {
        fastify.log.info('New WebSocket connection for media stream');

        let geminiSession = null;
        let streamSid = null;
        let callSid = null;
        let audioBuffer = Buffer.alloc(0);

        // Initialize Gemini Live session
        async function initGeminiSession() {
            try {
                geminiSession = await genAI.live.connect({
                    model: MODEL_ID,
                    config: {
                        responseModalities: [Modality.AUDIO],
                        systemInstruction: {
                            parts: [{ text: SYSTEM_PROMPT }]
                        },
                        speechConfig: {
                            voiceConfig: {
                                prebuiltVoiceConfig: {
                                    voiceName: 'Orus'
                                }
                            },
                            languageCode: 'ar-EG'
                        }
                    }
                });

                fastify.log.info('Gemini Live session connected');

                // Handle responses from Gemini
                geminiSession.on('audio', (audioData) => {
                    if (streamSid && socket.readyState === 1) {
                        try {
                            // Convert PCM 16kHz to μ-law 8kHz for Twilio
                            const pcmBuffer = Buffer.from(audioData, 'base64');
                            const resampledPcm = resample(pcmBuffer, 24000, 8000);
                            const ulawBuffer = convertPcmBufferToUlaw(resampledPcm);

                            const mediaMessage = {
                                event: 'media',
                                streamSid: streamSid,
                                media: {
                                    payload: ulawBuffer.toString('base64')
                                }
                            };

                            socket.send(JSON.stringify(mediaMessage));
                        } catch (error) {
                            fastify.log.error('Error sending audio to Twilio:', error);
                        }
                    }
                });

                geminiSession.on('error', (error) => {
                    fastify.log.error('Gemini session error:', error);
                });

                geminiSession.on('close', () => {
                    fastify.log.info('Gemini session closed');
                });

            } catch (error) {
                fastify.log.error('Error initializing Gemini session:', error);
            }
        }

        // Handle messages from Twilio
        socket.on('message', async (message) => {
            try {
                const data = JSON.parse(message.toString());

                switch (data.event) {
                    case 'connected':
                        fastify.log.info('Twilio media stream connected');
                        break;

                    case 'start':
                        streamSid = data.start.streamSid;
                        callSid = data.start.customParameters?.callSid;
                        fastify.log.info(`Stream started: ${streamSid}, Call: ${callSid}`);

                        // Initialize Gemini session when stream starts
                        await initGeminiSession();
                        break;

                    case 'media':
                        if (geminiSession && data.media.payload) {
                            try {
                                // Convert μ-law 8kHz to PCM 16kHz for Gemini
                                const ulawBuffer = Buffer.from(data.media.payload, 'base64');
                                const pcmBuffer = convertUlawBufferToPcm(ulawBuffer);
                                const resampledPcm = resample(pcmBuffer, 8000, 16000);

                                // Accumulate audio data
                                audioBuffer = Buffer.concat([audioBuffer, resampledPcm]);

                                // Send audio in chunks (every 100ms worth of audio at 16kHz = 3200 bytes)
                                if (audioBuffer.length >= 3200) {
                                    const chunk = audioBuffer.slice(0, 3200);
                                    audioBuffer = audioBuffer.slice(3200);

                                    await geminiSession.sendRealtimeInput({
                                        audio: {
                                            data: chunk.toString('base64'),
                                            mimeType: 'audio/pcm;rate=16000'
                                        }
                                    });
                                }
                            } catch (error) {
                                fastify.log.error('Error processing audio:', error);
                            }
                        }
                        break;

                    case 'stop':
                        fastify.log.info('Stream stopped');
                        if (geminiSession) {
                            try {
                                await geminiSession.close();
                            } catch (e) {
                                // Ignore close errors
                            }
                            geminiSession = null;
                        }
                        break;
                }
            } catch (error) {
                fastify.log.error('Error handling WebSocket message:', error);
            }
        });

        socket.on('close', () => {
            fastify.log.info('WebSocket connection closed');
            if (geminiSession) {
                try {
                    geminiSession.close();
                } catch (e) {
                    // Ignore close errors
                }
                geminiSession = null;
            }
        });

        socket.on('error', (error) => {
            fastify.log.error('WebSocket error:', error);
        });
    });
});

// Start server
async function start() {
    try {
        await registerPlugins();

        await fastify.listen({
            port: PORT,
            host: '0.0.0.0'
        });

        fastify.log.info(`🚀 Server running on port ${PORT}`);
        fastify.log.info(`📊 Dashboard: http://localhost:${PORT}`);
        fastify.log.info(`📞 Twilio Webhook: POST /incoming-call`);
        fastify.log.info(`🔌 WebSocket: /media-stream`);
    } catch (error) {
        fastify.log.error(error);
        process.exit(1);
    }
}

start();
