
"use client";

import { useEffect, useState } from "react";
import Image from "next/image";

export default function ChristmasGreeting() {
  const [isOpen, setIsOpen] = useState(true);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event) => {
      if (event.key === "Escape") setIsOpen(false);
    };

    const previousOverflow = document.body.style.overflow;
    document.addEventListener("keydown", handleKeyDown);
    document.body.style.overflow = "hidden";

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <>
      <style jsx global>{`
        .christmas-overlay {
          position: fixed;
          inset: 0;
          z-index: 99999;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
          background: rgba(5, 16, 13, .72);
          backdrop-filter: blur(9px);
          animation: christmasFade .35s ease;
        }

        .christmas-modal {
          position: relative;
          width: min(720px, 100%);
          overflow: hidden;
          border: 1px solid rgba(222, 190, 113, .45);
          border-radius: 24px;
          background:
            radial-gradient(circle at 15% 10%, #245344 0%, transparent 38%),
            linear-gradient(135deg, #102d25, #071b17 75%);
          box-shadow: 0 30px 100px rgba(0,0,0,.5);
          color: #fff;
        }

        .christmas-content {
          display: grid;
          grid-template-columns: .9fr 1.1fr;
          align-items: center;
          gap: 15px;
          padding: 28px 36px;
        }

        .christmas-close {
          position: absolute;
          z-index: 5;
          top: 17px;
          right: 18px;
          width: 36px;
          height: 36px;
          border: 1px solid rgba(255,255,255,.3);
          border-radius: 50%;
          background: rgba(255,255,255,.08);
          color: white;
          font-size: 25px;
          cursor: pointer;
        }

        .christmas-art {
          display: flex;
          align-items: center;
          justify-content: center;
        }

        .christmas-art img {
          display: block;
          width: 100%;
          max-width: 280px;
          height: auto;
          object-fit: contain;
          filter: drop-shadow(0 15px 25px rgba(0,0,0,.25));
        }

        .christmas-brand {
          margin-bottom: 18px;
          color: #e9d39b;
          font-size: 16px;
          font-weight: 700;
          letter-spacing: 3px;
        }

        .christmas-eyebrow {
          margin-bottom: 8px;
          color: #d9bc79;
          font-size: 10px;
          font-weight: 700;
          letter-spacing: 4px;
        }

        .christmas-message h1 {
          margin: 0;
          color: #fff6df;
          font-family: Georgia, serif;
          font-size: clamp(36px, 5vw, 54px);
          font-weight: 400;
          line-height: 1.15;
        }

        .christmas-message h1 span {
          display: block;
          color: #e7c477;
          font-style: italic;
        }

        .christmas-divider {
          display: flex;
          align-items: center;
          gap: 12px;
          margin: 8px 0 20px;
          color: #e5bd6d;
        }

        .christmas-divider::before,
        .christmas-divider::after {
          width: 50px;
          height: 1px;
          background: #a98a50;
          content: "";
        }

        .christmas-description {
          margin: 0 0 14px;
          color: #e0e9e3;
          font-size: 14px;
          line-height: 1.8;
        }

        .christmas-continue {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 14px;
          margin-top: 12px;
          padding: 14px 24px;
          border: none;
          border-radius: 30px;
          background: linear-gradient(135deg, #e8c779, #c69a47);
          color: #142d23;
          font-size: 14px;
          font-weight: 700;
          cursor: pointer;
          transition: transform .2s, box-shadow .2s;
        }

        .christmas-continue:hover {
          transform: translateY(-2px);
          box-shadow: 0 8px 25px rgba(214,177,94,.25);
        }

        .christmas-signature {
          display: flex;
          flex-direction: column;
          gap: 5px;
          margin-top: 16px;
          color: #d9d8c7;
          font-size: 13px;
        }

        .christmas-signature strong {
          color: #e8c779;
          font-size: 15px;
        }

        .christmas-decoration {
          position: absolute;
          inset: 0;
          pointer-events: none;
        }

        .christmas-decoration span {
          position: absolute;
          color: rgba(235,205,137,.55);
          animation: christmasTwinkle 3s ease-in-out infinite;
        }

        .christmas-decoration span:nth-child(1) {
          top: 12%;
          left: 45%;
        }

        .christmas-decoration span:nth-child(2) {
          top: 65%;
          left: 48%;
          font-size: 20px;
        }

        .christmas-decoration span:nth-child(3) {
          top: 25%;
          right: 8%;
          font-size: 22px;
        }

        .christmas-decoration span:nth-child(4) {
          bottom: 10%;
          right: 43%;
        }

        @keyframes christmasFade {
          from { opacity: 0; }
          to { opacity: 1; }
        }

        @keyframes christmasTwinkle {
          0%, 100% { opacity: .3; }
          50% { opacity: 1; }
        }

        @media (max-width: 650px) {
          .christmas-content {
            grid-template-columns: 1fr;
            gap: 5px;
            padding: 24px 20px 20px;
            text-align: center;
          }

          .christmas-art img {
            max-width: 150px;
            max-height: 160px;
          }

          .christmas-brand {
            margin-bottom: 15px;
          }

          .christmas-divider {
            justify-content: center;
          }

          .christmas-signature {
            align-items: center;
          }
        }

        @media (max-width: 380px) {
          .christmas-content {
            padding: 18px 14px 14px;
          }

          .christmas-art img {
            max-width: 120px;
            max-height: 130px;
          }

          .christmas-description {
            font-size: 13px;
          }
        }
      `}</style>

      <div
        className="christmas-overlay"
        onClick={() => setIsOpen(false)}
      >
        <section
          className="christmas-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="christmas-title"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="christmas-close"
            onClick={() => setIsOpen(false)}
            aria-label="Close greeting"
          >
            ×
          </button>

          <div className="christmas-decoration" aria-hidden="true">
            <span>✦</span>
            <span>❄</span>
            <span>✧</span>
            <span>❄</span>
          </div>

          <div className="christmas-content">
            <div className="christmas-art">
              <Image
                src="/images/christmas-tree.png"
                width={1247}
                height={1261}
                sizes="(max-width: 380px) 120px, (max-width: 650px) 150px, 280px"
                alt="Christmas tree and gifts"
              />
            </div>

            <div className="christmas-message">
              <div className="christmas-brand">
                ✦ NEXGO ✦
              </div>

              <h1 id="christmas-title">
                Merry <span>Christmas!</span>
              </h1>

              <div className="christmas-divider">
                <span>✦</span>
              </div>

              <p className="christmas-description">
                May this Christmas bring happiness,
                prosperity, and exciting new opportunities
                to your business.
              </p>

              <button
                type="button"
                className="christmas-continue"
                onClick={() => setIsOpen(false)}
              >
                Continue to Dashboard <span>→</span>
              </button>

              <p className="christmas-signature">
                With warm wishes,
                <strong>Team NEXGO</strong>
              </p>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
