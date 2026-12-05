#!/bin/zsh
# Joins the cloned-voice lines (clone.py output, NN.mp3) into one narration take: 0.5 s lead, 1.0 s between lines.
# Each line is trimmed of its own leading/trailing silence first, so build-voice.py splits the take on the real breaks.
#   zsh docs/video/voice-take.sh VOICE_DIR OUT.m4a
set -e
export PATH=/opt/homebrew/bin:$PATH
D=$1; OUT=$2; L=$D/concat.txt; : > $L
ffmpeg -v error -y -f lavfi -i anullsrc=r=44100:cl=mono -t 0.5 $D/lead.wav
ffmpeg -v error -y -f lavfi -i anullsrc=r=44100:cl=mono -t 1.0 $D/gap.wav
echo "file '$D/lead.wav'" >> $L
for f in $D/[0-9][0-9].mp3; do
  w=${f%.mp3}.wav
  ffmpeg -v error -y -i $f -ac 1 -ar 44100 -af "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08,areverse" $w
  echo "file '$w'" >> $L; echo "file '$D/gap.wav'" >> $L
done
ffmpeg -v error -y -f concat -safe 0 -i $L -c:a aac -b:a 192k $OUT
ffprobe -v error -show_entries format=duration -of csv=p=0 $OUT
