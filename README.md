# NextGen Academy — Full-Stack Coaching Management Platform

Brand: NextGen Academy (Premium Navy Blue #0A192F + Gold #D4AF37)
Languages: Bengali + English
Exams: SSC, Railway, WBCS, Banking, Police & Other Govt Exams

## Structure
- `database/nextgen_academy_schema.sql`: Complete PostgreSQL schema + seed data
- `backend/`: Node.js + Express REST API (Auth, OTP, Courses, Payments, Exams, Admin)
- `web/`: Next.js Website, Student Portal & `/admin` Control Panel
- `mobile/`: Flutter Android App (Splash, Auth/OTP, Courses, Live/Recorded/PDF, MCQ Exam, Profile)

## Quick Start
1. Database: `psql -U postgres -d nextgen_academy -f database/nextgen_academy_schema.sql`
2. Backend: `cd backend && cp .env.example .env && npm install && npm start`
3. Web & Admin: `cd web && cp .env.local.example .env.local && npm install && npm run dev`
4. Default Super Admin: `admin@nextgenacademy.in` / `Admin@12345`
