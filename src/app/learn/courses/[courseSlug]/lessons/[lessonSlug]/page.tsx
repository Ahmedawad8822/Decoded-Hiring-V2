import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { resolveLessonRedirect } from "@/features/slug-redirects/service";
import { getServerSession } from "@/lib/auth";
import {
  getCourseCurriculum,
  getLearnerCourseBySlug,
  getPublishedCourseBySlug,
  getPublishedLessonBySlug,
  parseLessonBody,
} from "@/features/courses/service";
import { getEnrollment } from "@/features/enrollments/service";
import { hasLearnerAccess } from "@/features/enrollments/access";
import { getEnrollmentProgress, getLessonContinuationHref } from "@/features/progress/service";
import { getLessonResources } from "@/features/courses/service";
import { signCourseResourceUrls } from "@/lib/course-resources/signed-url";
import { ContentBlockRenderer } from "@/components/publishing/ContentBlockRenderer";
import { buildYouTubeEmbedUrl, extractYouTubeVideoId } from "@/features/courses/youtube";
import { CompleteButton } from "@/components/learner/complete-button";
import { LessonVideoPlayer } from "@/components/learner/lesson-video-player";
import { getMyVideoPosition } from "@/features/video-positions/service";
import { QuizPanel } from "@/components/learner/quiz-panel";
import { LessonNotesPanel } from "@/components/learner/lesson-notes-panel";
import { LessonQuestionsPanel } from "@/components/learner/lesson-questions-panel";
import { LessonPlayerShell } from "@/components/learner/lesson-player-shell";
import { getMyLessonNote } from "@/features/notes/service";
import {
  listMyLessonQuestions,
  listPublicLessonQuestions,
} from "@/features/lesson-questions/service";
import {
  getLearnerQuizForLesson,
  getLearnerQuizStats,
  getQuizLessonIds,
} from "@/features/quizzes/service";

import { getLessonReadAccess } from "@/features/courses/lesson-access";
import { findSequentialBlocker, isLessonReleased, lessonReleaseAt } from "@/features/courses/release";
import { lessonMetaLabel } from "@/features/courses/metadata";
import { LocalDate } from "@/components/learner/local-date";

export async function generateMetadata(props: {
  params: Promise<{ courseSlug: string; lessonSlug: string }>;
}) {
  const { courseSlug, lessonSlug } = await props.params;
  const course = await getPublishedCourseBySlug(courseSlug);
  const lesson = course ? await getPublishedLessonBySlug(course.id, lessonSlug) : null;
  return {
    title: lesson && course ? `${lesson.title} · ${course.title} | Decoded Hiring` : "Lesson | Decoded Hiring",
  };
}

export default async function LessonPlayerPage(props: {
  params: Promise<{ courseSlug: string; lessonSlug: string }>;
}) {
  const { courseSlug, lessonSlug } = await props.params;
  // Archived courses stay visible to already-entitled learners (correction D);
  // everyone else 404s here exactly as before.
  const session = await getServerSession();
  const course = await getLearnerCourseBySlug(courseSlug, session?.user?.id);
  // Stale course and/or lesson slug: one permanent redirect to the current URL.
  const lesson = course ? await getPublishedLessonBySlug(course.id, lessonSlug) : null;
  if (!course || !lesson) {
    const target = await resolveLessonRedirect(courseSlug, lessonSlug);
    if (target) permanentRedirect(target);
    notFound();
  }

  // Server-side read gate; preview does not authorize progress or resources.
  const enrollment = session?.user ? await getEnrollment(session.user.id, course.id) : null;
  const activeEnrollment = hasLearnerAccess(enrollment) ? enrollment : null;
  const readAccess = getLessonReadAccess({ signedIn: Boolean(session?.user), enrolled: Boolean(activeEnrollment), course, lesson });
  if (readAccess === "denied") {
    return (
      <main className="sec-app learner-page" id="main">
        <div className="wrap learner-column">
          <p className="a-micro learner-mb-6">
            <Link className="learner-inherit" href={`/learn/courses/${course.slug}`}>
              {course.title.toUpperCase()}
            </Link>
          </p>
          <h1 className="a-h1">Enrollment required</h1>
          <p className="muted-strong learner-intro">
            “{lesson.title}” is part of {course.title}. Enroll to unlock the lesson content,
            videos, and downloadable resources.
          </p>
          <div className="learner-mt-16">
            <Link className="btn primary learner-link" href={`/learn/courses/${course.slug}`}>
              Go to course →
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const curriculum = await getCourseCurriculum(course.id);
  const lessonSection = curriculum.find((c) => c.section.id === lesson.sectionId)?.section ?? null;
  // DRIP (Batch J): enrolled learners see a locked state — never the body,
  // video, resources, quiz or notes — until the release instant. Admins bypass
  // (they never hold an enrollment here; Studio has its own surface).
  const releaseAt =
    activeEnrollment && readAccess === "enrolled"
      ? lessonReleaseAt(lessonSection, lesson, activeEnrollment.enrolledAt)
      : null;
  if (releaseAt && activeEnrollment && !isLessonReleased(lessonSection, lesson, activeEnrollment.enrolledAt)) {
    return (
      <main className="sec-app learner-page" id="main">
        <div className="wrap learner-column">
          <p className="a-micro learner-mb-6">
            <Link className="learner-inherit" href={`/learn/courses/${course.slug}`}>
              {course.title.toUpperCase()}
            </Link>
          </p>
          <h1 className="a-h1"><span aria-hidden="true">🔒 </span>{lesson.title}</h1>
          <p className="muted-strong learner-intro">
            This lesson <LocalDate iso={releaseAt.toISOString()} prefix="unlocks" />.
            {course.notifyUnlocks ? " We\u2019ll email you when it\u2019s ready." : " Come back then to continue."}
          </p>
          <div className="learner-mt-16">
            <Link className="btn primary learner-link" href={`/learn/courses/${course.slug}`}>
              Back to course →
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const progress = activeEnrollment ? await getEnrollmentProgress(activeEnrollment) : null;
  const completedSet = new Set(progress?.completedLessonIds ?? []);
  // SEQUENTIAL (learner polish): locked until every earlier required lesson
  // is complete. Previews stay readable; drip and sequential combine (both
  // must allow). The blocker doubles as the "continue here" link target.
  const flatLessons = curriculum.flatMap((c) => c.publishedLessons);
  const sequentialBlockerId =
    course.sequential && activeEnrollment && readAccess === "enrolled" && !lesson.isPreview
      ? findSequentialBlocker(flatLessons, completedSet, lesson.id)
      : null;
  const sequentialBlocker = sequentialBlockerId
    ? (flatLessons.find((l) => l.id === sequentialBlockerId) ?? null)
    : null;
  if (sequentialBlocker) {
    return (
      <main className="sec-app learner-page" id="main">
        <div className="wrap learner-column">
          <p className="a-micro learner-mb-6">
            <Link className="learner-inherit" href={`/learn/courses/${course.slug}`}>
              {course.title.toUpperCase()}
            </Link>
          </p>
          <h1 className="a-h1"><span aria-hidden="true">🔒 </span>{lesson.title}</h1>
          <p className="muted-strong learner-intro">
            Finish the previous lesson to unlock this one.
          </p>
          <div className="learner-mt-16">
            <Link className="btn primary learner-link" href={`/learn/courses/${course.slug}/lessons/${sequentialBlocker.slug}`}>
              Continue with {sequentialBlocker.title} →
            </Link>
          </div>
        </div>
      </main>
    );
  }
  const resources = activeEnrollment ? await getLessonResources(lesson.id) : [];
  // Short-lived per-learner download links: each href carries a token bound
  // to this learner + resource (about 10 minutes). The page stays private
  // and dynamic via the learn layout, so tokens never persist in a cache.
  const signedResourceHrefs =
    activeEnrollment && session?.user
      ? await signCourseResourceUrls(resources, session.user.id)
      : new Map<string, string>();
  const blocks = parseLessonBody(lesson);
  const embedUrl = lesson.videoUrl ? buildYouTubeEmbedUrl(lesson.videoUrl) : null;
  // Learner polish: enrolled learners get the resume/auto-complete player;
  // previews and signed-out readers keep the plain iframe.
  const videoId = lesson.videoUrl ? extractYouTubeVideoId(lesson.videoUrl) : null;
  const [quiz, quizLessonIds, myNote, videoPosition, myQuestions, publicQuestions] = await Promise.all([
    getLearnerQuizForLesson(lesson.id),
    getQuizLessonIds(course.id),
    activeEnrollment ? getMyLessonNote(session!.user.id, lesson.id, { enrolledAt: activeEnrollment.enrolledAt }) : Promise.resolve(null),
    activeEnrollment ? getMyVideoPosition(session!.user.id, lesson.id) : Promise.resolve(null),
    activeEnrollment ? listMyLessonQuestions(session!.user.id, lesson.id, course.id) : Promise.resolve([]),
    activeEnrollment ? listPublicLessonQuestions(lesson.id, session!.user.id) : Promise.resolve([]),
  ]);
  const quizStats = quiz && activeEnrollment
    ? await getLearnerQuizStats(session!.user.id, quiz.id)
    : { bestScore: null, attemptCount: 0, passed: false };
  const quizGateBlocked = Boolean(
    activeEnrollment &&
    quiz?.requirePass &&
    !quizStats.passed &&
    !completedSet.has(lesson.id),
  );

  const flat = flatLessons;
  const idx = flat.findIndex((l) => l.id === lesson.id);
  const prev = idx > 0 && (activeEnrollment || flat[idx - 1].isPreview) ? flat[idx - 1] : null;
  const next = idx >= 0 && idx < flat.length - 1 && (activeEnrollment || flat[idx + 1].isPreview) ? flat[idx + 1] : null;

  const continueHref = getLessonContinuationHref(course, lesson.id, flat, progress?.completedLessonIds ?? []);
  const finishHref = progress?.completed ? `/learn/courses/${course.slug}/complete` : `/learn/courses/${course.slug}`;

  const positionLabel = `LESSON ${idx + 1} OF ${flat.length}`;

  const curriculumNav = (
    <nav className="curriculum" aria-label="Curriculum">
      <div className="cu-head">
        <p className="t">{course.title}</p>
        <p className="s mono">
          {progress ? `${progress.completedRequired} / ${progress.totalRequired} LESSONS · ${progress.percent}%` : "FREE PREVIEW"}
        </p>
      </div>
      {curriculum.map((entry) => (
        <div key={entry.section.id}>
          <p className="cu-sec">{entry.section.title}</p>
          {entry.publishedLessons.map((l) => {
            const done = completedSet.has(l.id);
            const current = l.id === lesson.id;
            const lockedAt =
              activeEnrollment && readAccess === "enrolled"
                ? lessonReleaseAt(entry.section, l, activeEnrollment.enrolledAt)
                : null;
            const isLocked =
              lockedAt !== null &&
              activeEnrollment !== null &&
              !isLessonReleased(entry.section, l, activeEnrollment.enrolledAt);
            // Sequential lock shares the 🔒 tick; the lesson page explains it.
            const isSequentiallyLocked =
              course.sequential &&
              activeEnrollment !== null &&
              readAccess === "enrolled" &&
              !l.isPreview &&
              findSequentialBlocker(flat, completedSet, l.id) !== null;
            return (
              <Link
                key={l.id}
                className={`cu-lesson${done ? " done" : ""}${current ? " current" : ""}`}
                href={activeEnrollment || l.isPreview ? `/learn/courses/${course.slug}/lessons/${l.slug}` : `/learn/courses/${course.slug}`}
                aria-current={current ? true : undefined}
              >
                <span className="tick">{done ? "✓" : isLocked || isSequentiallyLocked ? "🔒" : ""}</span>
                <span className="lrn-lesson-info">
                  <span>{l.title}</span>
                  <span className="lrn-lesson-meta">
                    {isLocked && lockedAt ? (
                      <LocalDate iso={lockedAt.toISOString()} prefix="Unlocks" />
                    ) : (
                      lessonMetaLabel(l, false, quizLessonIds.has(l.id))
                    )}
                  </span>
                </span>
                {l.isPreview && course.status === "published" && <span className="lrn-preview-badge">Preview</span>}
                {!l.required && <span className="opt">OPTIONAL</span>}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );

  return (
    <LessonPlayerShell curriculumNav={curriculumNav}>
      <article className="lesson has-mobile-bar">
        <p className="ls-position">{positionLabel} — {course.title.toUpperCase()}</p>
        <h1 className="a-h1 learner-mt-8">{lesson.title}</h1>
        <p className="lrn-lesson-meta">{lessonMetaLabel(lesson, resources.length > 0, Boolean(quiz))}</p>
        {readAccess === "preview" && <p className="learner-mt-12">Free preview · Enroll for the full course, progress tracking and downloadable resources.</p>}

        {embedUrl && activeEnrollment && videoId && (
          <LessonVideoPlayer
            videoId={videoId}
            title={lesson.title}
            courseSlug={course.slug}
            lessonSlug={lesson.slug}
            enrollmentId={activeEnrollment.id}
            lessonId={lesson.id}
            initialPositionSeconds={videoPosition?.positionSeconds ?? null}
            initialDurationSeconds={videoPosition?.durationSeconds ?? null}
            alreadyDone={completedSet.has(lesson.id)}
          />
        )}
        {embedUrl && !activeEnrollment && (
          <div className="lesson-video">
            <iframe
              className="lesson-video-frame"
              src={embedUrl}
              title={`${lesson.title} — video`}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
        )}

        <div className="ls-body learner-mt-20">
          <ContentBlockRenderer blocks={blocks} />
        </div>

        {resources.length > 0 && (
          <section className="learner-mt-36" aria-label="Lesson resources">
            <p className="a-micro learner-mb-10">THIS LESSON&apos;S RESOURCES</p>
            <div className="resource-list">
              {resources.map((r) => (
                <a key={r.id} className="resource-row" href={signedResourceHrefs.get(r.id)} download>
                  <span className="rr-ico" aria-hidden="true">▼</span>
                  <span className="rr-main">
                    <b>{r.title}</b>
                    <span>PDF · {(r.size / 1024).toFixed(0)} KB · INCLUDED WITH COURSE</span>
                  </span>
                  <span className="rr-dl">Download</span>
                </a>
              ))}
            </div>
          </section>
        )}

        {readAccess === "enrolled" && activeEnrollment && (
          <LessonNotesPanel
            courseSlug={course.slug}
            lessonSlug={lesson.slug}
            initialBody={myNote?.body ?? ""}
            initialUpdatedAt={myNote?.updatedAt.toISOString() ?? null}
          />
        )}

        {readAccess === "enrolled" && activeEnrollment && (
          <LessonQuestionsPanel
            courseSlug={course.slug}
            lessonSlug={lesson.slug}
            initialMine={myQuestions.map((question) => ({
              id: question.id,
              body: question.body,
              status: question.status,
              answerBody: question.answerBody,
              answeredAt: question.answeredAt ? question.answeredAt.toISOString() : null,
            }))}
            initialPublic={publicQuestions.map((question) => ({
              id: question.id,
              body: question.body,
              answerBody: question.answerBody,
              answeredAt: question.answeredAt.toISOString(),
            }))}
          />
        )}

        {quiz && (
          <QuizPanel
            quiz={quiz}
            mode={activeEnrollment ? "enrolled" : "preview"}
            stats={quizStats}
            courseSlug={course.slug}
            lessonSlug={lesson.slug}
          />
        )}

        <div className="ls-actions">
          {prev ? (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}/lessons/${prev.slug}`}>
              ← Previous
            </Link>
          ) : (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}`}>
              ← Course
            </Link>
          )}
          {activeEnrollment ? (
            quizGateBlocked && quiz ? (
              <span className="lesson-completion-control">
                <span className="quiz-gate-hint">Pass the quiz ({quiz.passPercent}%) to complete this lesson</span>
              </span>
            ) : (
              <CompleteButton
                key={lesson.id}
                enrollmentId={activeEnrollment.id}
                lessonId={lesson.id}
                alreadyDone={completedSet.has(lesson.id)}
                continueHref={continueHref}
              />
            )
          ) : <Link className="btn primary learner-link" href={`/learn/courses/${course.slug}`}>Enroll in course →</Link>}
          {next ? (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}/lessons/${next.slug}`}>
              Next →
            </Link>
          ) : (
            <Link className="btn secondary learner-link" href={finishHref}>
              Finish →
            </Link>
          )}
        </div>

        <div className="ls-mobile-bar" role="region" aria-label="Lesson actions">
          {prev ? (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}/lessons/${prev.slug}`} aria-label="Previous lesson">
              ←
            </Link>
          ) : (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}`} aria-label="Back to course">
              ←
            </Link>
          )}
          {activeEnrollment ? (
            quizGateBlocked && quiz ? (
              <span className="lesson-completion-control">
                <span className="quiz-gate-hint">Pass the quiz ({quiz.passPercent}%) to complete this lesson</span>
              </span>
            ) : (
              <CompleteButton
                key={lesson.id}
                enrollmentId={activeEnrollment.id}
                lessonId={lesson.id}
                alreadyDone={completedSet.has(lesson.id)}
                continueHref={continueHref}
              />
            )
          ) : <Link className="btn primary learner-link" href={`/learn/courses/${course.slug}`}>Enroll in course →</Link>}
          {next ? (
            <Link className="btn secondary learner-link" href={`/learn/courses/${course.slug}/lessons/${next.slug}`} aria-label="Next lesson">
              Next →
            </Link>
          ) : (
            <Link className="btn secondary learner-link" href={finishHref} aria-label={progress?.completed ? "Done — see completion" : "Done — back to course"}>
              Done →
            </Link>
          )}
        </div>
      </article>
    </LessonPlayerShell>
  );
}
