import mongoose from 'mongoose';

const scholarshipTestSchema = new mongoose.Schema(
  {
    testName: {
      type: String,
      required: true,
    },
    description: {
      type: String,
      default: '',
    },
    eligibleClasses: {
      type: [Number],
      required: true,
      enum: [7, 8, 9, 10, 11, 12],
    },
    subjects: {
      type: [String],
      required: true,
      enum: ['Math', 'Science', 'English', 'History'],
    },
    durationMins: {
      type: Number,
      required: true,
      default: 60,
    },
    questionsPerSubject: {
      type: Number,
      required: true,
      default: 15,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: String,
      default: 'admin',
    },
    shareLink: {
      type: String,
      unique: true,
      sparse: true,
    },
    totalAttempts: {
      type: Number,
      default: 0,
    },
    /**
     * Which bank new attempts on this paper draw questions from.
     * Absent (every paper made before the pipeline bank) = the `class_N`
     * banks of the main database, filtered to the Scholarship/AGTS board — as
     * before. 'pipeline' = the question pipeline bank (QUESTION_DATABASE_URI).
     * Each attempt records its own source, so changing this never affects an
     * attempt already started.
     */
    questionSource: {
      type: String,
      enum: ['legacy', 'pipeline'],
      required: false,
    },
    /**
     * Who can find this paper.
     * Absent or 'public' (every paper made before this option) = listed on
     * the AGAT page, as before. 'private' = never listed and never picked
     * automatically; it opens ONLY through its share link, which then carries
     * an unguessable suffix (the database id does not open it).
     */
    visibility: {
      type: String,
      enum: ['public', 'private'],
      required: false,
    },
  },
  { timestamps: true }
);

export interface IScholarshipTest extends mongoose.Document {
  testName: string;
  description?: string;
  eligibleClasses: number[];
  subjects: string[];
  durationMins: number;
  questionsPerSubject: number;
  isActive: boolean;
  createdBy: string;
  shareLink?: string;
  totalAttempts: number;
  questionSource?: 'legacy' | 'pipeline';
  visibility?: 'public' | 'private';
  createdAt: Date;
  updatedAt: Date;
}

export default mongoose.model<IScholarshipTest>('ScholarshipTest', scholarshipTestSchema);
