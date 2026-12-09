import React, { useState } from 'react';
import { UserAccount, PlatformType } from '../types.ts';
import { Smartphone, Globe, Sparkles, X, ShieldAlert, CheckCircle, Info } from 'lucide-react';

interface NewProjectModalProps {
  currentUser: UserAccount;
  onClose: () => void;
  onCreate: (data: { title: string; description: string; platform: PlatformType }) => Promise<void>;
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({
  currentUser,
  onClose,
  onCreate,
}) => {
  const [platform, setPlatform] = useState<PlatformType>('ANDROID');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRegular = currentUser.role === 'REGULAR_CLIENT';
  const androidTrialUsed = isRegular && currentUser.freeTrialUsed.androidApp;
  const webTrialUsed = isRegular && currentUser.freeTrialUsed.website;

  const currentSelectionDisabled = (platform === 'ANDROID' && androidTrialUsed) || (platform === 'WEBSITE' && webTrialUsed);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) {
      setError('يرجى ملء اسم المشروع ووصف الفكرة.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      await onCreate({ title, description, platform });
      onClose();
    } catch (err: any) {
      setError(err.message || 'حدث خطأ أثناء إنشاء المشروع');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" dir="rtl">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-xl overflow-hidden shadow-2xl">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 p-5 bg-slate-950/50">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-100">تأسيس مشروع جديد مع بَنْجَر</h3>
              <p className="text-xs text-slate-400">حدد نوع المنصة وأدخل تفاصيل الفكرة للبدء في مرحلة المشاورة</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          
          {error && (
            <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-xs flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Platform Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-2">المنصة المستهدفة:</label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setPlatform('ANDROID')}
                className={`p-4 rounded-xl border text-right transition flex flex-col justify-between cursor-pointer ${
                  platform === 'ANDROID'
                    ? 'border-amber-500 bg-amber-500/10 text-amber-200'
                    : 'border-slate-800 bg-slate-950/40 hover:bg-slate-800 text-slate-400'
                }`}
              >
                <div className="flex items-center justify-between w-full mb-2">
                  <Smartphone className="w-5 h-5 text-amber-400" />
                  {platform === 'ANDROID' && <CheckCircle className="w-4 h-4 text-amber-400" />}
                </div>
                <div>
                  <div className="font-bold text-sm text-slate-100">تطبيق Android</div>
                  <div className="text-xs text-slate-400 mt-1">توليد APK وتوقيعه، مع خيار إنشاء AAB لمتجر Google Play.</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setPlatform('WEBSITE')}
                className={`p-4 rounded-xl border text-right transition flex flex-col justify-between cursor-pointer ${
                  platform === 'WEBSITE'
                    ? 'border-amber-500 bg-amber-500/10 text-amber-200'
                    : 'border-slate-800 bg-slate-950/40 hover:bg-slate-800 text-slate-400'
                }`}
              >
                <div className="flex items-center justify-between w-full mb-2">
                  <Globe className="w-5 h-5 text-sky-400" />
                  {platform === 'WEBSITE' && <CheckCircle className="w-4 h-4 text-sky-400" />}
                </div>
                <div>
                  <div className="font-bold text-sm text-slate-100">موقع ويب متكامل</div>
                  <div className="text-xs text-slate-400 mt-1">React 19 + Tailwind v4 مع رابط معاينة حية سحابي.</div>
                </div>
              </button>
            </div>
          </div>

          {/* Regular Client Trial Notice */}
          {isRegular && (
            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-slate-300">
                <Info className="w-3.5 h-3.5 text-amber-400" />
                <span>حالة التجربة المجانية لحسابك:</span>
              </div>
              <div className="flex items-center justify-between text-slate-400 pt-1">
                <span>تطبيق Android المجاني:</span>
                <span className={androidTrialUsed ? 'text-red-400' : 'text-emerald-400 font-medium'}>
                  {androidTrialUsed ? 'تم استهلاكه' : 'متاح للتجربة الآن'}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>موقع الويب المجاني:</span>
                <span className={webTrialUsed ? 'text-red-400' : 'text-emerald-400 font-medium'}>
                  {webTrialUsed ? 'تم استهلاكه' : 'متاح للتجربة الآن'}
                </span>
              </div>
            </div>
          )}

          {/* Title */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1.5">اسم المشروع:</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="مثال: تطبيق توصيل الطلبات السريع"
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 transition"
              required
            />
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1.5">وصف الفكرة والميزات المطلوبة:</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="اكتب بالتفصيل ما الذي تريده من التطبيق، الشاشات، آلية تسجيل الدخول، هل يحتاج للعمل أوفلاين..."
              rows={4}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 transition resize-none"
              required
            />
          </div>

          {/* Notice on Android Compatibility */}
          {platform === 'ANDROID' && (
            <div className="p-3 bg-amber-500/5 border border-amber-500/20 rounded-xl text-xs text-amber-300/90 leading-relaxed">
              <span className="font-bold">ملاحظة هندسية موثقة:</span> سيتم إعداد المشروع وفق معيار <strong>Android 5.0 (API 21) كحد أدنى</strong> لضمان عمل تقنيات التشفير الحديثة (TLS 1.3) وتغطية 99.2% من الأجهزة العالمية بأمان ودون انهيارات.
            </div>
          )}

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-medium text-slate-400 hover:bg-slate-800 transition cursor-pointer"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={loading || currentSelectionDisabled}
              className={`px-5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-2 ${
                currentSelectionDisabled
                  ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-lg shadow-amber-500/20 cursor-pointer'
              }`}
            >
              {loading ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-slate-950 border-t-transparent rounded-full animate-spin"></div>
                  <span>جارٍ التأسيس...</span>
                </>
              ) : (
                <span>إنشاء والبدء في المشاورة</span>
              )}
            </button>
          </div>

        </form>

      </div>
    </div>
  );
};
