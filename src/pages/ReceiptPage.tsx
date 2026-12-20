import React from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useSchool } from "@/lib/schoolContext";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Printer, ArrowLeft, CheckCircle2, AlertCircle, Clock, Download } from "lucide-react";
import { generateReceiptPdf, parsePaymentItems } from "@/lib/generateReceiptPdf";

const formatNaira = (amount: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 0 }).format(amount);

const ReceiptPage = () => {
  const { slug, paymentId } = useParams<{ slug: string; paymentId: string }>();
  const navigate = useNavigate();
  const { student, school, feeItems, payments, isStudentLoggedIn } = useSchool();

  if (!isStudentLoggedIn || !student) {
    navigate(`/school/${slug}`);
    return null;
  }

  const payment = paymentId === "latest"
    ? payments[payments.length - 1]
    : payments.find((p) => p.id === paymentId);

  if (!payment) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <p className="text-muted-foreground">Receipt not found</p>
          <Button variant="link" onClick={() => navigate(`/school/${slug}/student`)}>Back to Dashboard</Button>
        </div>
      </div>
    );
  }

  const transactionItems = parsePaymentItems(payment.items);
  const creditedAmount = Number(payment.amount || 0);
  const grossTransferred =
    payment.expected_total_kobo && Number(payment.expected_total_kobo) > 0
      ? Number(payment.expected_total_kobo) / 100
      : null;
  const serviceCharge =
    grossTransferred !== null && grossTransferred > creditedAmount + 0.005
      ? Math.round((grossTransferred - creditedAmount) * 100) / 100
      : null;

  const totalFees = feeItems.reduce((s, f) => s + Number(f.amount), 0);
  const totalPaid = feeItems.reduce((s, f) => s + Number(f.paid), 0);
  const totalOutstanding = totalFees - totalPaid;

  const paidFees = feeItems.filter((f) => f.status === "paid");
  const partialFees = feeItems.filter((f) => f.status === "partial");
  const unpaidFees = feeItems.filter((f) => f.status === "unpaid");

  return (
    <div className="min-h-screen bg-background p-4">
      <div className="max-w-lg mx-auto">
        <div className="no-print mb-4 flex gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate(`/school/${slug}/student`)} className="gap-2">
            <ArrowLeft className="w-4 h-4" /> Back to Dashboard
          </Button>
          <Button size="sm" onClick={() => window.print()} className="gap-2">
            <Printer className="w-4 h-4" /> Print
          </Button>
          <Button size="sm" variant="outline" onClick={() => generateReceiptPdf({
            schoolName: school?.name || "School",
            studentName: student.name,
            studentId: student.student_id,
            studentClass: student.class,
            term: student.term,
            session: student.session,
            reference: payment.reference,
            date: payment.date,
            method: payment.method,
            totalPaid: creditedAmount,
            totalTransferred: grossTransferred ?? undefined,
            serviceCharge: serviceCharge ?? undefined,
            items: transactionItems,
            feesSummary: { totalFees, totalPaid, totalOutstanding },
          })} className="gap-2">
            <Download className="w-4 h-4" /> Download PDF
          </Button>
        </div>

        <Card className="shadow-lg">
          <CardHeader className="text-center border-b pb-6">
            <div className="flex items-center justify-center gap-2 mb-2">
              <img src="/logo.jpeg" alt="" className="w-10 h-10 rounded-lg object-contain" />
            </div>
            <h1 className="text-xl font-bold">EduLedger<span className="text-primary font-bold">NG</span></h1>
            <p className="text-sm text-muted-foreground">{school?.name || "School"}</p>
            <p className="text-xs text-muted-foreground mt-1">PAYMENT RECEIPT</p>
          </CardHeader>
          <CardContent className="pt-6 space-y-4">
            {/* Student Info */}
            <div className="grid grid-cols-2 gap-y-2 text-sm">
              <p className="text-muted-foreground">Student Name</p>
              <p className="font-medium text-right">{student.name}</p>
              <p className="text-muted-foreground">Student ID</p>
              <p className="font-mono text-right">{student.student_id}</p>
              <p className="text-muted-foreground">Class</p>
              <p className="text-right">{student.class}</p>
              <p className="text-muted-foreground">Term / Session</p>
              <p className="text-right">{student.term} — {student.session}</p>
            </div>

            <Separator />

            {/* Transaction Info */}
            <div className="grid grid-cols-2 gap-y-2 text-sm">
              <p className="text-muted-foreground">Transaction Ref</p>
              <p className="font-mono text-right text-xs">{payment.reference}</p>
              <p className="text-muted-foreground">Date & Time</p>
              <p className="text-right">{new Date(payment.date).toLocaleString("en-NG", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })}</p>
              <p className="text-muted-foreground">Payment Method</p>
              <p className="text-right">{payment.method}</p>
            </div>

            <Separator />

            {/* Items Paid in this transaction */}
            <div className="text-sm">
              <p className="font-semibold mb-2">Fees Paid in This Transaction</p>
              <div className="space-y-1">
                {transactionItems.map((item, i) => (
                  <div key={i} className="flex items-center justify-between py-1">
                    <span>{item.name}</span>
                    {item.amount > 0 && (
                      <span className="font-medium">{formatNaira(item.amount)}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <Separator />

            {serviceCharge !== null && grossTransferred !== null ? (
              <div className="space-y-1.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total Transferred</span>
                  <span className="font-medium">{formatNaira(grossTransferred)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Service &amp; Transfer Charge (~1.5%)</span>
                  <span className="font-medium">&minus; {formatNaira(serviceCharge)}</span>
                </div>
                <Separator className="my-1" />
                <div className="flex items-center justify-between pt-1">
                  <p className="text-lg font-bold">Credited to School Fees</p>
                  <p className="text-2xl font-bold text-primary">{formatNaira(creditedAmount)}</p>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between">
                <p className="text-lg font-bold">Amount Paid</p>
                <p className="text-2xl font-bold text-primary">{formatNaira(creditedAmount)}</p>
              </div>
            )}

            <Separator />

            {/* Full fee status breakdown */}
            {paidFees.length > 0 && (
              <div className="text-sm">
                <div className="flex items-center gap-2 mb-2">
                  <CheckCircle2 className="w-4 h-4 text-primary" />
                  <p className="font-semibold">Fully Cleared Fees</p>
                </div>
                <div className="space-y-1 pl-6">
                  {paidFees.map((fee) => (
                    <div key={fee.id} className="flex items-center justify-between py-1">
                      <span>{fee.name}</span>
                      <Badge variant="outline" className="bg-primary/10 text-primary border-primary/30 text-xs">{formatNaira(Number(fee.amount))}</Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {partialFees.length > 0 && (
              <div className="text-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Clock className="w-4 h-4 text-amber-500" />
                  <p className="font-semibold">Partially Paid Fees</p>
                </div>
                <div className="space-y-1 pl-6">
                  {partialFees.map((fee) => (
                    <div key={fee.id} className="flex items-center justify-between py-1">
                      <div>
                        <span>{fee.name}</span>
                        <span className="text-muted-foreground ml-1 text-xs">({formatNaira(Number(fee.paid))} of {formatNaira(Number(fee.amount))})</span>
                      </div>
                      <Badge variant="outline" className="bg-amber-500/10 text-amber-600 border-amber-500/30 text-xs">Bal: {formatNaira(Number(fee.amount) - Number(fee.paid))}</Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {unpaidFees.length > 0 && (
              <div className="text-sm">
                <div className="flex items-center gap-2 mb-2">
                  <AlertCircle className="w-4 h-4 text-destructive" />
                  <p className="font-semibold">Outstanding Fees (Unpaid)</p>
                </div>
                <div className="space-y-1 pl-6">
                  {unpaidFees.map((fee) => (
                    <div key={fee.id} className="flex items-center justify-between py-1">
                      <span>{fee.name}</span>
                      <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30 text-xs">{formatNaira(Number(fee.amount))}</Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <Separator />

            {/* Account Summary */}
            <div className="text-sm rounded-lg bg-muted/50 p-4 space-y-2">
              <p className="font-semibold text-center mb-3">Account Summary</p>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Total Fees</span>
                <span className="font-medium">{formatNaira(totalFees)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Total Paid</span>
                <span className="font-medium text-primary">{formatNaira(totalPaid)}</span>
              </div>
              <Separator />
              <div className="flex justify-between font-bold">
                <span>Total Outstanding</span>
                <span className={totalOutstanding > 0 ? "text-destructive" : "text-primary"}>{formatNaira(totalOutstanding)}</span>
              </div>
            </div>

            <div className="text-center text-xs text-muted-foreground pt-4 border-t">
              <p>This is a computer-generated receipt and is valid without a signature.</p>
              <p className="mt-1">EduLedgerNG &copy; {new Date().getFullYear()}</p>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default ReceiptPage;
