# Letto automaticamente da gunicorn anche quando Render lo avvia come "gunicorn app:app".
# I download YouTube possono durare minuti: thread per non bloccare il sito e timeout ampio.
worker_class = "gthread"
threads = 4
timeout = 300
accesslog = "-"
access_log_format = '%(h)s %(t)s "%(m)s %(U)s %(H)s" %(s)s %(b)s'
