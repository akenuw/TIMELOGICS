import { useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, CheckCircle2, AlertCircle } from 'lucide-react';
import { detectLiveFace, isFaceWorkerReady } from '../biometrics/faceEngine';

interface FaceCaptureProps {
  onCapture: (base64: string, livenessFrames?: string[], direction?: number) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
  activeLiveness?: boolean;
  canStart?: boolean;
}

const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export default function FaceCapture({ onCapture, onError, disabled, activeLiveness = false, canStart = true }: FaceCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const activeRunRef = useRef(0);
  const [ready, setReady] = useState(false);
  const [captured, setCaptured] = useState(false);
  const [preview, setPreview] = useState('');
  const [cameraError, setCameraError] = useState('');
  const [instruction, setInstruction] = useState('Position your face in the frame');
  const [capturing, setCapturing] = useState(false);
  const [started, setStarted] = useState(!activeLiveness);

  useEffect(() => {
    if (activeLiveness && !started) return undefined;
    let cancelled = false;
    navigator.mediaDevices
      ?.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.onloadedmetadata = () => setReady(true);
        }
      })
      .catch(() => {
        const msg = 'Camera access denied. Please allow camera permissions in your browser.';
        setCameraError(msg);
        onError?.(msg);
      });

    return () => {
      cancelled = true;
      activeRunRef.current++;
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [activeLiveness, started]);

  function captureFrame(maxWidth = 640, quality = 0.85) {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth || !video.videoHeight) return null;

    const scale = Math.min(1, maxWidth / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  }

  async function capture() {
    if (capturing) return;
    const runId = ++activeRunRef.current;
    const stale = () => activeRunRef.current !== runId;
    setCapturing(true);
    try {
      if (!activeLiveness) {
        const photo = captureFrame(640, 0.85);
        if (photo && !stale()) {
          setPreview(photo);
          setCaptured(true);
          onCapture(photo);
        }
        return;
      }

      const direction = crypto.getRandomValues(new Uint8Array(1))[0] % 2 ? 1 : -1;
      const dirLabel = direction === 1 ? 'left' : 'right';
      const canTrack = isFaceWorkerReady();

      // Step 1: Center frontal frame
      let first: string | null = null;
      let baseYaw = 0;
      setInstruction('Look straight at the camera');
      if (canTrack) {
        const deadline = Date.now() + 5000;
        while (!stale() && Date.now() < deadline) {
          await pause(180);
          if (stale()) return;
          const frame = captureFrame(640, 0.85);
          if (!frame) continue;
          const res = await detectLiveFace(frame);
          if (stale()) return;
          if (res.ok && typeof res.yaw === 'number') {
            first = frame;
            baseYaw = res.yaw;
            break;
          }
          if (res.error && res.error !== 'not_ready') setInstruction(res.error);
        }
        if (!first && !stale()) {
          first = captureFrame(640, 0.85);
        }
      } else {
        await pause(600);
        if (stale()) return;
        first = captureFrame(640, 0.85);
      }
      if (!first || stale()) return;

      // Step 2: Directed head turn (live-tracked when face engine is loaded)
      let second: string | null = null;
      let midYaw = baseYaw;
      setInstruction(`Turn slightly to your ${dirLabel}`);
      if (canTrack) {
        const deadline = Date.now() + 5500;
        while (!stale() && Date.now() < deadline) {
          await pause(140);
          if (stale()) return;
          const frame = captureFrame(640, 0.85);
          if (!frame) continue;
          const res = await detectLiveFace(frame);
          if (stale()) return;
          if (res.ok && typeof res.yaw === 'number') {
            const delta = (res.yaw - baseYaw) * direction;
            if (delta >= 0.075) {
              second = frame;
              midYaw = res.yaw;
              break;
            }
            if (delta <= -0.075) {
              setInstruction(`Other way — turn slightly to your ${dirLabel}`);
            } else {
              setInstruction(`Turn slightly to your ${dirLabel}`);
            }
          }
        }
        if (!second && !stale()) second = captureFrame(640, 0.85);
      } else {
        await pause(1700);
        if (stale()) return;
        second = captureFrame(640, 0.85);
      }
      if (!second || stale()) return;

      // Step 3: Return to center
      let third: string | null = null;
      setInstruction('Great! Now look straight at the camera');
      if (canTrack) {
        const deadline = Date.now() + 5000;
        while (!stale() && Date.now() < deadline) {
          await pause(140);
          if (stale()) return;
          const frame = captureFrame(640, 0.85);
          if (!frame) continue;
          const res = await detectLiveFace(frame);
          if (stale()) return;
          if (res.ok && typeof res.yaw === 'number') {
            const returned = (midYaw - res.yaw) * direction;
            const recentered = Math.abs(res.yaw - baseYaw);
            if (returned >= 0.045 && recentered <= 0.13) {
              third = frame;
              break;
            }
          }
        }
        if (!third && !stale()) third = captureFrame(640, 0.85);
      } else {
        await pause(1300);
        if (stale()) return;
        third = captureFrame(640, 0.85);
      }
      if (!third || stale()) return;

      setPreview(third);
      setCaptured(true);
      setInstruction('Verifying identity…');
      onCapture(third, [first, second, third], direction);
    } finally {
      if (!stale()) setCapturing(false);
    }
  }

  useEffect(() => {
    if (activeLiveness && started && ready && !captured && !capturing && !disabled) {
      void capture();
    }
  }, [activeLiveness, started, ready, captured, capturing, disabled]);

  function retake() {
    activeRunRef.current++;
    setCapturing(false);
    setCaptured(false);
    setPreview('');
    setInstruction('Position your face in the frame');
    onCapture('', []);
  }

  if (cameraError) {
    return (
      <div className="face-cam-error">
        <AlertCircle size={24} className="text-amber-500" />
        <p>{cameraError}</p>
      </div>
    );
  }

  return (
    <div className="face-cam-container">
      {activeLiveness && !started ? (
        <div className="face-cam-start">
          <p className="face-cam-hint">Enter the employee password first, then start face verification.</p>
          <button
            type="button"
            className="face-cam-btn primary"
            onClick={() => setStarted(true)}
            disabled={disabled || !canStart}
          >
            <Camera size={16} />
            <span>Start Face Verification</span>
          </button>
        </div>
      ) : null}
      {!captured ? (
        <div className="face-cam-viewport" style={activeLiveness && !started ? { display: 'none' } : undefined}>
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="face-cam-video"
          />
          {ready ? (
            <>
              <div className="face-cam-guide">
                <div className="face-cam-oval"></div>
                <span className="face-cam-hint">{instruction}</span>
              </div>
              {activeLiveness ? (
                <div className="face-cam-live-status" aria-live="polite">
                  <span>{instruction}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="face-cam-btn primary"
                  onClick={() => void capture()}
                  disabled={disabled || capturing}
                >
                  <Camera size={16} />
                  <span>Capture face photo</span>
                </button>
              )}
            </>
          ) : (
            <div className="face-cam-loading">
              <RefreshCw size={20} className="spin text-blue-400" />
              <span>Initializing camera…</span>
            </div>
          )}
        </div>
      ) : activeLiveness ? (
        <div className="face-cam-preview-box">
          <div className="face-cam-live-status success" aria-live="polite" style={{ marginBottom: '0.75rem' }}>
            <CheckCircle2 size={16} />
            <span>{instruction}</span>
          </div>
          <div className="face-cam-actions">
            <button
              type="button"
              className="face-cam-btn secondary"
              onClick={retake}
              disabled={disabled}
            >
              <RefreshCw size={14} />
              <span>Retry / Re-open Camera</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="face-cam-preview-box">
          <div className="face-cam-preview-img-wrap">
            <img src={preview} alt="Captured face" className="face-cam-preview-img" />
            <div className="face-cam-success-tag">
              <CheckCircle2 size={14} />
              <span>Face Captured</span>
            </div>
          </div>
          <div className="face-cam-actions">
            <button
              type="button"
              className="face-cam-btn secondary"
              onClick={retake}
              disabled={disabled}
            >
              <RefreshCw size={14} />
              <span>Retake Photo</span>
            </button>
          </div>
        </div>
      )}
      <canvas ref={canvasRef} hidden />
    </div>
  );
}
